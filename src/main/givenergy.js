'use strict';
/**
 * GivEnergy client: readings over the LAN inverter, control over the cloud.
 *
 * Readings read the inverter's Modbus registers directly (no token, no rate
 * limit) and fall back to api.givenergy.cloud. Control — timed charge,
 * discharge and export schedules, solar charging and the battery options —
 * writes through the cloud only, because GivEnergy documents no local write
 * socket and a blind local write can leave an inverter misconfigured.
 *
 * The API key lives in the DPAPI vault (secrets.js). It is read in the main
 * process only and never crosses the IPC bridge.
 */
const defaultHttp = require('./http');
const modbus = require('./givenergy-modbus');
const { createUsageLog, dayOf } = require('./givenergy-usage');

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
  /* Half-hourly usage kept from the LAN counters, one file in the data folder. */
  const usage = opts.usage || createUsageLog({ file: opts.usagePath || null });
  /* The portal's own internal API, read with the panel's sign-in: no token. */
  const portal = opts.portal || null;
  let lastSerial = '';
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
  /* The last 429 says when the daily allowance comes back, so a publish
     refuses before it spends another call. */
  let allowance = { until: 0, retryAfterSeconds: 0, message: '' };
  /* A spent allowance survives a restart: the window must not attempt a load
     it already knows cannot succeed today. */
  if (store) {
    try {
      const saved = (store.get().ui || {}).givenergyAllowance;
      const until = saved ? Number(saved.until) : 0;
      if (Number.isFinite(until) && until > Date.now()) {
        allowance = {
          until,
          retryAfterSeconds: 0,
          message: typeof saved.message === 'string' && saved.message ? saved.message : 'GivEnergy rate-limited this key (HTTP 429) earlier today.',
        };
      }
    } catch {
      /* an unreadable record just means nothing is known yet */
    }
  }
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
    noteAllowance(response);
    /* Headers and body go back with the reply: the 429 body says exactly
       which allowance ran out, and retry-after says when it resets. */
    return {
      url,
      ok: Boolean(response.ok),
      status: response.status,
      headers: response.headers || null,
      body: response.body || '',
      json: response.json,
      error: response.error,
    };
  }

  function humanDuration(rawSeconds) {
    const seconds = Number(rawSeconds);
    if (!Number.isFinite(seconds) || seconds <= 0) return '';
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.round((seconds % 3600) / 60);
    const parts = [];
    if (hours) parts.push(`${hours} hour${hours === 1 ? '' : 's'}`);
    if (minutes) parts.push(`${minutes} minute${minutes === 1 ? '' : 's'}`);
    return parts.join(' ');
  }

  /** The API's own 429 body names the allowance and the reset time: repeat
      that instead of guessing at a one-minute wait. */
  function rateLimitMessage(response) {
    const headers = response.headers || {};
    let message = '';
    if (response.json && typeof response.json.message === 'string') message = response.json.message;
    else if (response.body) {
      try {
        const parsed = JSON.parse(response.body);
        if (parsed && typeof parsed.message === 'string') message = parsed.message;
      } catch {
        message = '';
      }
    }
    const retry = humanDuration(headers['retry-after']);
    const parts = ['GivEnergy rate-limited this key (HTTP 429).'];
    if (message) parts.push(message);
    if (retry) parts.push(`The allowance resets in ${retry}.`);
    parts.push('Local inverter readings do not use it.');
    return parts.join(' ');
  }

  /** A message that says what to do, not just what went wrong. */
  function describeFailure(response) {
    if (response.status === 401 || response.status === 403) {
      return `GivEnergy rejected the token (HTTP ${response.status}). Tokens expire and carry scopes, so generate a new one at givenergy.cloud → Account Settings → API Tokens with full scopes, and make sure the inverter is online.`;
    }
    if (response.status === 429) return rateLimitMessage(response);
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

  /* ----------------------------------------------------- control (writes)
     GivEnergy only exposes control through the cloud, so every write needs
     the token. The local register block stays read-only: a wrong local write
     can leave an inverter misconfigured, and this app will not risk it blind. */
  const PRESET_IDS = ['timed-charge', 'timed-discharge', 'timed-export'];
  const SLOT_TIME = /^([01]\d|2[0-3]):[0-5]\d$/;
  const CONTROL_CACHE_MS = 2 * 60 * 1000;
  /* Control is cached per section: loading everything at once costs eleven
     cloud requests against the same rate limit. */
  const CONTROL_SECTIONS = ['schedules', 'battery', 'ev'];
  let controlCache = {};

  /** The portal's Battery Options: operating range (reserve and cutoff) plus
      charge and discharge power, which the API stores per setting id. */
  const BATTERY_SETTINGS = {
    reserve: { id: 71, label: 'Battery reserve (%)', min: 4, max: 100 },
    chargePower: { id: 72, label: 'Battery charge power (W)', min: 0, max: 10000 },
    dischargePower: { id: 73, label: 'Battery discharge power (W)', min: 0, max: 10000 },
    cutoff: { id: 75, label: 'Battery cutoff (%)', min: 4, max: 100 },
  };

  /** POST as the cloud's settings API expects: JSON in, JSON out. */
  /** A 429 sets when the daily allowance comes back; a success clears it.
      The window reads this before it draws, so a spent allowance is shown
      without another attempt being made. */
  function noteAllowance(response) {
    if (response.status === 429) {
      const seconds = Number(response.headers && response.headers['retry-after']);
      allowance = {
        until: Number.isFinite(seconds) && seconds > 0 ? Date.now() + seconds * 1000 : Date.now() + 15 * 60 * 1000,
        retryAfterSeconds: Number.isFinite(seconds) ? seconds : 0,
        message: rateLimitMessage(response),
      };
    } else if (response.ok) {
      allowance = { until: 0, retryAfterSeconds: 0, message: '' };
    }
    if (!store) return;
    const blocked = allowance.until > Date.now();
    try {
      store.update((state) => {
        state.ui.givenergyAllowance = {
          blocked,
          resetsAt: blocked ? resetLabel(allowance.until) : '',
          until: blocked ? allowance.until : 0,
          message: blocked ? allowance.message : '',
        };
      }, { reason: 'givenergy-allowance', snapshot: false });
    } catch (error) {
      log(`givenergy: could not record the allowance state (${error.message})`);
    }
  }

  /** A spent allowance refuses a cloud read before it spends an attempt:
      an attempted call is still a call, and it cannot succeed anyway. */
  function requireAllowance(what) {
    if (allowance.until <= Date.now()) return;
    throw new Error(
      `${allowance.message || 'GivEnergy rate-limited this key (HTTP 429).'} ${what} was not attempted, because it cannot succeed until then. The local inverter above reads the same values for free, and the GivEnergy portal panel changes them with your portal sign-in.`
    );
  }

  function post(key, pathname, body) {
    const url = `${API_BASE}${pathname}`;
    return http
      .getJson(url, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${key}`,
          accept: 'application/json',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body || {}),
        timeoutMs: REQUEST_TIMEOUT_MS,
      })
      .then((response) => {
        noteAllowance(response);
        return {
        url,
        ok: Boolean(response.ok),
        status: response.status,
        headers: response.headers || null,
        body: response.body || '',
        json: response.json,
        error: response.error,
        };
      });
  }

  /** A 200 can still carry {"success": false}: that is a refusal, and a
      write must never look done when the inverter said no. */
  function refusalOf(reply) {
    if (!reply.ok) return '';
    const answer = reply.json && reply.json.data;
    if (answer && typeof answer === 'object' && answer.success === false) {
      return answer.message || 'GivEnergy refused the write (success: false).';
    }
    if (reply.json && reply.json.success === false) {
      return reply.json.message || 'GivEnergy refused the write (success: false).';
    }
    return '';
  }

  function requireRange(value, min, max, label) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < min || number > max) {
      throw new Error(`${label} must be between ${min} and ${max}.`);
    }
    return number;
  }

  /** Slots are checked here, not by the inverter: a bad time or limit must
      never reach the hardware. */
  function normaliseSlots(rawSlots) {
    if (rawSlots !== undefined && rawSlots !== null && !Array.isArray(rawSlots)) {
      throw new Error('A schedule takes a list of slots.');
    }
    const slots = Array.isArray(rawSlots) ? rawSlots : [];
    if (slots.length > 10) throw new Error('A schedule takes at most 10 slots.');
    return slots.map((slot, index) => {
      const start = String((slot && slot.start_time) || '').trim();
      const end = String((slot && slot.end_time) || '').trim();
      if (!SLOT_TIME.test(start) || !SLOT_TIME.test(end)) {
        throw new Error(`Slot ${index + 1} needs a start and an end time as HH:MM.`);
      }
      if (start === end) throw new Error(`Slot ${index + 1} starts and ends at the same time.`);
      return {
        start_time: start,
        end_time: end,
        percent_limit: Math.round(
          requireRange(slot && slot.percent_limit, 4, 100, `Slot ${index + 1} battery limit (%)`)
        ),
      };
    });
  }

  function requireKey() {
    const key = apiKey();
    if (!key) throw new Error('Control needs the GivEnergy token: paste it in this view and press Save key.');
    return key;
  }

  async function readPreset(key, serial, presetId) {
    const reply = await get(key, `/inverter/${encodeURIComponent(serial)}/presets/${presetId}`);
    if (!reply.ok || !reply.json || !reply.json.data) {
      return { presetId, error: describeFailure(reply) };
    }
    const raw = reply.json.data.value || reply.json.data;
    return {
      presetId,
      name: reply.json.data.name || presetId,
      enabled: Boolean(raw && raw.enabled),
      slots: (Array.isArray(raw && raw.slots) ? raw.slots : []).map((slot) => ({
        start_time: String(slot.start_time || ''),
        end_time: String(slot.end_time || ''),
        percent_limit: finite(slot.percent_limit),
      })),
    };
  }

  async function readSolarCharging(key, serial) {
    const reply = await get(key, `/inverter/${encodeURIComponent(serial)}/settings/106/read`);
    if (!reply.ok || !reply.json || !reply.json.data) return { error: describeFailure(reply) };
    return { enabled: finite(reply.json.data.value) === 2 };
  }

  async function readEvControl(key) {
    const list = await get(key, '/ev-charger');
    if (!list.ok || !list.json || !Array.isArray(list.json.data) || !list.json.data.length) {
      return { error: describeFailure(list) };
    }
    const charger = list.json.data[0];
    if (!charger || !charger.uuid) return { error: 'No EV charger on this account, or it reports no uuid.' };
    const uuid = charger.uuid;
    const commands = `/ev-charger/${encodeURIComponent(uuid)}/commands`;
    const plugAndGo = await get(key, `${commands}/set-plug-and-go`);
    const powerLimit = await get(key, `${commands}/adjust-charge-power-limit`);
    const sessionLimit = await get(key, `${commands}/set-session-energy-limit`);
    const payload = (reply) => (reply.ok && reply.json && reply.json.data !== undefined ? reply.json.data : null);
    const plugData = payload(plugAndGo);
    const powerData = payload(powerLimit);
    const sessionData = payload(sessionLimit);
    const limitsOf = (data) =>
      data && typeof data === 'object'
        ? {
            min: finite(data.min),
            max: finite(data.max),
            value: finite(data.value),
            unit: data.unit || '',
          }
        : null;
    return {
      uuid,
      status: mapEVChargerStatus(charger.status),
      plugAndGo:
        typeof plugData === 'boolean'
          ? plugData
          : plugData && typeof plugData.enabled === 'boolean'
            ? plugData.enabled
            : null,
      powerLimit: limitsOf(powerData),
      sessionLimit: limitsOf(sessionData),
      plugError: plugAndGo.ok ? null : describeFailure(plugAndGo),
      powerError: powerLimit.ok ? null : describeFailure(powerLimit),
      sessionError: sessionLimit.ok ? null : describeFailure(sessionLimit),
    };
  }

  async function readBatteryOptions(key, serial) {
    const options = [];
    for (const [field, spec] of Object.entries(BATTERY_SETTINGS)) {
      const reply = await get(key, `/inverter/${encodeURIComponent(serial)}/settings/${spec.id}/read`);
      options.push({
        field,
        id: spec.id,
        label: spec.label,
        min: spec.min,
        max: spec.max,
        value:
          reply.ok && reply.json && reply.json.data !== undefined && reply.json.data !== null
            ? finite(reply.json.data.value)
            : null,
        error: reply.ok ? null : describeFailure(reply),
      });
    }
    return options;
  }

  /** One control section per call: 'schedules', 'battery' or 'ev'. Reading
      all three costs eleven cloud requests, so each loads on demand. */
  async function controlState(section) {
    requireAllowance('the cloud read');
    const key = requireKey();
    const which = CONTROL_SECTIONS.includes(section) ? section : 'schedules';
    const cached = controlCache[which];
    if (cached && Date.now() - cached.at < CONTROL_CACHE_MS) {
      return Object.assign({ ok: true, cached: true }, cached.state);
    }
    const account = await resolveAccount(key);
    if (!account.ok) throw new Error(account.error);
    const state = {
      ok: true,
      cached: false,
      section: which,
      serial: account.serial,
      fetchedAt: new Date().toISOString(),
    };
    if (which === 'schedules') {
      const presets = [];
      for (const presetId of PRESET_IDS) presets.push(await readPreset(key, account.serial, presetId));
      state.presets = presets;
      state.solarCharging = await readSolarCharging(key, account.serial);
    }
    if (which === 'battery') state.options = await readBatteryOptions(key, account.serial);
    if (which === 'ev') state.ev = await readEvControl(key);
    controlCache[which] = { at: Date.now(), state };
    return state;
  }

  /** Write only the battery options that changed. Everything is checked
      before the first write, so a typo cannot leave it half-applied. */
  async function saveBatteryOptions(values) {
    requireAllowance('the battery options write');
    const checked = planBatteryOptions(values);
    const key = requireKey();
    const account = await resolveAccount(key);
    if (!account.ok) throw new Error(account.error);
    return writeBatteryOptions(key, account, checked);
  }

  /** Check the battery options, with no network: the writes use this. */
  function planBatteryOptions(values) {
    const wanted = values && typeof values === 'object' ? values : {};
    const entries = Object.entries(wanted).filter(
      ([, value]) => value !== undefined && value !== null && value !== ''
    );
    if (!entries.length) throw new Error('Nothing to save: change a battery option first.');
    const checked = entries.map(([field, value]) => {
      const spec = BATTERY_SETTINGS[field];
      if (!spec) throw new Error(`Unknown battery option "${field}".`);
      return {
        field,
        id: spec.id,
        label: spec.label,
        value: Math.round(requireRange(value, spec.min, spec.max, spec.label)),
      };
    });
    /* The operating range is a pair: reserve must sit at or below cutoff. */
    const byField = Object.fromEntries(checked.map((entry) => [entry.field, entry.value]));
    if (byField.reserve !== undefined && byField.cutoff !== undefined && byField.reserve > byField.cutoff) {
      throw new Error(
        `The operating range is wrong: reserve (${byField.reserve}%) is above cutoff (${byField.cutoff}%). Set reserve at or below cutoff.`
      );
    }
    return checked;
  }

  /** Write the checked battery options: the key and account are resolved. */
  async function writeBatteryOptions(key, account, checked) {
    const written = [];
    for (const entry of checked) {
      const reply = await post(key, `/inverter/${encodeURIComponent(account.serial)}/settings/${entry.id}/write`, {
        value: entry.value,
      });
      const refused = reply.ok ? refusalOf(reply) : describeFailure(reply);
      if (refused) {
        throw new Error(
          `${entry.label} was not written: ${refused}${written.length ? ` (already written: ${written.join(', ')})` : ''}`
        );
      }
      written.push(`${entry.label} = ${entry.value}`);
    }
    controlCache = {};
    log(`givenergy: battery options written (${written.join(', ')})`);
    return { ok: true, written: checked.map((entry) => ({ field: entry.field, value: entry.value })) };
  }

  /** Save a timed charge, discharge or export schedule. */
  async function savePreset(presetId, settings) {
    requireAllowance('the schedule write');
    if (!PRESET_IDS.includes(presetId)) {
      throw new Error(`Unknown schedule "${presetId}". Pick timed-charge, timed-discharge or timed-export.`);
    }
    const enabled = Boolean(settings && settings.enabled);
    /* Check the slots before touching the network: a bad value must not reach
       the inverter. */
    const slots = normaliseSlots(settings && settings.slots);
    const key = requireKey();
    const account = await resolveAccount(key);
    if (!account.ok) throw new Error(account.error);
    const saved = await writePreset(key, account, presetId, enabled, slots);
    return Object.assign({ ok: true, presetId }, saved);
  }

  /** The preset write itself: the key and account are already resolved. */
  async function writePreset(key, account, presetId, enabled, slots) {
    const reply = await post(
      key,
      `/inverter/${encodeURIComponent(account.serial)}/presets/${presetId}`,
      { enabled, slots }
    );
    controlCache = {};
    if (!reply.ok) throw new Error(describeFailure(reply));
    const refused = refusalOf(reply);
    if (refused) throw new Error(`GivEnergy did not accept the ${presetId} schedule: ${refused}`);
    log(`givenergy: saved ${presetId} (${enabled ? 'enabled' : 'disabled'}, ${slots.length} slots)`);
    return { enabled, slots };
  }

  /** Setting 106 is solar charging: 2 on, 0 off. */
  async function setSolarCharging(enabled) {
    requireAllowance('the solar charging write');
    const key = requireKey();
    const account = await resolveAccount(key);
    if (!account.ok) throw new Error(account.error);
    const reply = await post(key, `/inverter/${encodeURIComponent(account.serial)}/settings/106/write`, {
      value: enabled ? 2 : 0,
    });
    controlCache = {};
    if (!reply.ok) throw new Error(describeFailure(reply));
    const refused = refusalOf(reply);
    if (refused) throw new Error(`GivEnergy did not accept solar charging: ${refused}`);
    log(`givenergy: solar charging ${enabled ? 'on' : 'off'}`);
    return { ok: true, enabled: Boolean(enabled) };
  }

  /* Only the commands this app offers, with their values checked first. */
  const EV_COMMANDS = {
    'start-charge': () => ({}),
    'stop-charge': () => ({}),
    'set-plug-and-go': (data) => ({ enabled: Boolean(data && data.enabled) }),
    'adjust-charge-power-limit': (data) => ({
      limit: requireRange(data && data.limit, 6, 32, 'EV charge power limit (A)'),
    }),
    'set-session-energy-limit': (data) => ({
      limit: requireRange(data && data.limit, 0.1, 250, 'EV session energy limit (kWh)'),
    }),
  };

  async function evCommand(command, data) {
    requireAllowance('the EV command');
    const build = EV_COMMANDS[command];
    if (!build) throw new Error(`Unknown EV command "${command}".`);
    const body = build(data);
    const key = requireKey();
    const list = await get(key, '/ev-charger');
    if (!list.ok || !list.json || !Array.isArray(list.json.data) || !list.json.data.length) {
      throw new Error(describeFailure(list));
    }
    const charger = list.json.data[0];
    if (!charger || !charger.uuid) throw new Error('No EV charger on this account.');
    const reply = await post(key, `/ev-charger/${encodeURIComponent(charger.uuid)}/commands/${command}`, body);
    controlCache = {};
    if (!reply.ok) throw new Error(describeFailure(reply));
    /* A 200 can still carry {"success": false}: do not report that as done. */
    const refused = refusalOf(reply);
    if (refused) throw new Error(refused);
    const answer = reply.json && reply.json.data;
    log(`givenergy: ev ${command} accepted`);
    return { ok: true, command, message: (answer && answer.message) || 'Command accepted.' };
  }

  /* ------------------------------------------------- local control (LAN)
     The dongle's holding registers carry the charge slots, the reserve and
     the cutoff, so writes there cost none of the token's 48 calls a day.
     Nothing is written until the registers have been read and the person
     has checked slot 1 against the portal: verification needs no API. */

  function readLocalControlRecord() {
    if (!store) return null;
    try {
      const record = (store.get().ui || {}).givenergyLocalControl;
      if (!record || typeof record !== 'object') return null;
      const number = (value) => (Number.isFinite(Number(value)) && value !== null ? Number(value) : null);
      return {
        verified: Boolean(record.verified),
        enabled: Boolean(record.enabled),
        verifiedAt: typeof record.verifiedAt === 'string' ? record.verifiedAt : '',
        inverter: typeof record.inverter === 'string' ? record.inverter : '',
        address: typeof record.address === 'string' ? record.address : '',
        matchedBy: typeof record.matchedBy === 'string' ? record.matchedBy : '',
        slot1: record.slot1 && typeof record.slot1 === 'object' ? record.slot1 : null,
        reserve: number(record.reserve),
        cutoff: number(record.cutoff),
      };
    } catch {
      return null;
    }
  }

  function writeLocalControlRecord(patch) {
    const base = readLocalControlRecord() || {
      verified: false,
      enabled: false,
      verifiedAt: '',
      inverter: '',
      address: '',
      slot1: null,
      reserve: null,
      cutoff: null,
    };
    const next = Object.assign({}, base, patch || {});
    if (store) {
      try {
        store.update((state) => {
          state.ui.givenergyLocalControl = next;
        }, { reason: 'givenergy-local-control', snapshot: false });
      } catch (error) {
        log(`givenergy: could not record local control (${error.message})`);
      }
    }
    return next;
  }

  /** Read the control registers and say whether slot 1 is the known charge. */
  async function localControl() {
    const host = localHostSetting();
    if (!host) {
      throw new Error('Set the inverter address in this view first: local control needs the inverter on the LAN.');
    }
    const read = await localReader.readControlRegisters(host, {});
    if (!read.ok) throw new Error(read.error);
    const record = readLocalControlRecord();
    return {
      ok: true,
      address: host,
      inverter: read.inverter,
      control: read.control,
      verified: Boolean(record && record.verified),
      enabled: Boolean(record && record.enabled),
      verifiedAt: (record && record.verifiedAt) || '',
      fetchedAt: new Date().toISOString(),
    };
  }

  /** The whole verification: the free register read, then the person checks
      slot 1 against the portal and confirms it here. Nothing in this path
      makes a cloud request, so a spent allowance cannot block the LAN
      writes, and no register is written before it. */
  async function confirmLocalControl() {
    const state = await localControl();
    const slot = state.control.chargeSlot1;
    const start = slot.start || '';
    const end = slot.end || '';
    /* A pair that is not two times means the map is not the one this app
       knows, so it is not recorded as verified. */
    if (!SLOT_TIME.test(start) || !SLOT_TIME.test(end)) {
      writeLocalControlRecord({ verified: false, enabled: false });
      throw new Error(
        `Slot 1 did not decode to two times (${start || '?'} → ${end || '?'}), so the register map is not confirmed. Nothing will be written locally.`
      );
    }
    const record = writeLocalControlRecord({
      verified: true,
      matchedBy: 'you',
      verifiedAt: state.fetchedAt,
      inverter: state.inverter,
      address: state.address,
      slot1: { start: slot.start, end: slot.end },
      reserve: state.control.batteryReserve,
      cutoff: state.control.batteryCutoff,
    });
    log(`givenergy: local control verified by hand on ${state.inverter} (slot 1 ${slot.start} → ${slot.end})`);
    return Object.assign({}, state, { record, matchedBy: 'you' });
  }

  async function enableLocalControl(enabled) {
    if (enabled) {
      /* A verification from the last ten minutes is used as it stands: that is
         the point of checking by hand when the allowance is gone. Older than
         that, enabling re-reads, because a stale verification is not one. */
      const record = readLocalControlRecord();
      const checkedAt = record ? Date.parse(record.verifiedAt) : NaN;
      const fresh = Boolean(record) && record.verified && Number.isFinite(checkedAt) && Date.now() - checkedAt < 10 * 60 * 1000;
      if (fresh) {
        writeLocalControlRecord({ enabled: true });
        log('givenergy: local control enabled on the existing verification');
        return { ok: true, enabled: true, verified: true };
      }
      /* There is no other way in: the free read and the person's own check
         are the whole verification, and neither needs the API. */
      throw new Error(
        'Nothing is confirmed yet: press Read registers, check slot 1 against the portal, then press “I checked it in the portal”. None of that needs an API call.'
      );
    }
    writeLocalControlRecord({ enabled: false });
    log('givenergy: local control disabled');
    return { ok: true, enabled: false };
  }

  function localGate() {
    const record = readLocalControlRecord();
    if (!record || !record.verified || !record.enabled) {
      throw new Error(
        'Local control is not enabled: read the registers, check slot 1 against the portal, press “I checked it in the portal”, then enable local control.'
      );
    }
    const host = localHostSetting();
    if (!host) throw new Error('Set the inverter address in this view first.');
    return { record, host };
  }

  /** Timed charge slot 1, its enable flag and the charge target SOC. */
  async function localSaveCharge(values) {
    const { host } = localGate();
    const enabled = Boolean(values && values.enabled);
    const start = String((values && values.start) || '').trim();
    const end = String((values && values.end) || '').trim();
    const startRaw = localReader.timeToRegister(start);
    const endRaw = localReader.timeToRegister(end);
    if (startRaw === null || endRaw === null) throw new Error('A slot needs a start and an end time as HH:MM.');
    if (start === end) throw new Error('The slot starts and ends at the same time.');
    const target = Math.round(requireRange(values && values.targetSoc, 4, 100, 'Charge target SOC (%)'));
    const registers = localReader.CONTROL_REGISTERS;
    const plan = [
      { register: registers.chargeSlot1.start, value: startRaw, label: 'Slot 1 start' },
      { register: registers.chargeSlot1.end, value: endRaw, label: 'Slot 1 end' },
      { register: registers.enableCharge, value: enabled ? 1 : 0, label: 'Charge enable' },
      { register: registers.chargeTargetSoc, value: target, label: 'Charge target SOC' },
    ];
    const written = [];
    for (const write of plan) {
      const result = await localReader.setRegister(host, { register: write.register, value: write.value });
      if (!result.ok) {
        throw new Error(
          `${write.label} was not written: ${result.error}${written.length ? ` (already written: ${written.join(', ')})` : ''}`
        );
      }
      written.push(`${write.label} = ${write.value}`);
    }
    writeLocalControlRecord({ slot1: { start, end }, verifiedAt: new Date().toISOString() });
    log(`givenergy: local charge schedule written (${written.join(', ')})`);
    return { ok: true, written: written.length, slot: { start, end, enabled, targetSoc: target } };
  }

  /** The portal's operating range: battery reserve and cutoff. */
  async function localSaveBattery(values) {
    const { host } = localGate();
    const readValue = (key, label) =>
      values && values[key] !== undefined && values[key] !== null && values[key] !== ''
        ? Math.round(requireRange(values[key], 4, 100, label))
        : null;
    const reserve = readValue('reserve', 'Battery reserve (%)');
    const cutoff = readValue('cutoff', 'Battery cutoff (%)');
    if (reserve === null && cutoff === null) throw new Error('Nothing to save: set the reserve or the cutoff first.');
    if (reserve !== null && cutoff !== null && reserve > cutoff) {
      throw new Error(
        `The operating range is wrong: reserve (${reserve}%) is above cutoff (${cutoff}%). Set reserve at or below cutoff.`
      );
    }
    const registers = localReader.CONTROL_REGISTERS;
    const plan = [];
    if (reserve !== null) plan.push({ register: registers.batteryReserve, value: reserve, label: 'Battery reserve (%)' });
    if (cutoff !== null) plan.push({ register: registers.batteryCutoff, value: cutoff, label: 'Battery cutoff (%)' });
    const written = [];
    for (const write of plan) {
      const result = await localReader.setRegister(host, { register: write.register, value: write.value });
      if (!result.ok) {
        throw new Error(
          `${write.label} was not written: ${result.error}${written.length ? ` (already written: ${written.join(', ')})` : ''}`
        );
      }
      written.push(`${write.label} = ${write.value}`);
    }
    writeLocalControlRecord({
      reserve: reserve === null ? undefined : reserve,
      cutoff: cutoff === null ? undefined : cutoff,
      verifiedAt: new Date().toISOString(),
    });
    log(`givenergy: local battery options written (${written.join(', ')})`);
    return { ok: true, written };
  }

  /** Publish the managed charge slot, reserve and cutoff to the GivEnergy
      portal itself: the same preset and settings writes the portal's pages
      make. Every value is checked before the first write, and each write
      counts against the token's 48 calls a day. */
  async function publishSettings(values) {
    /* Refuse before the first request when the allowance is spent: an
       attempted call is still a call, and it cannot succeed anyway. */
    if (allowance.until > Date.now()) {
      throw new Error(
        `The token’s 48-call allowance is spent until ${resetLabel(allowance.until)}, so nothing was sent. Write slot 1 on the inverter over the LAN, or change it in the GivEnergy portal panel.`
      );
    }
    const start = String((values && values.start) || '').trim();
    const end = String((values && values.end) || '').trim();
    if (!SLOT_TIME.test(start) || !SLOT_TIME.test(end)) {
      throw new Error('A slot needs a start and an end time as HH:MM.');
    }
    if (start === end) throw new Error('The slot starts and ends at the same time.');
    const target = Math.round(requireRange(values && values.targetSoc, 4, 100, 'Charge target SOC (%)'));
    const reserve = Math.round(requireRange(values && values.reserve, 4, 100, 'Battery reserve (%)'));
    const cutoff = Math.round(requireRange(values && values.cutoff, 4, 100, 'Battery cutoff (%)'));
    if (reserve > cutoff) {
      throw new Error(
        `The operating range is wrong: reserve (${reserve}%) is above cutoff (${cutoff}%). Set reserve at or below cutoff.`
      );
    }
    /* One account lookup for all three writes: the preset and the two
       settings go out with the same serial. */
    const key = requireKey();
    const account = await resolveAccount(key);
    if (!account.ok) throw new Error(account.error);
    const calls = (account.cached ? 0 : 1) + 1 + 2;
    const slot = await writePreset(key, account, 'timed-charge', Boolean(values && values.enabled), [
      { start_time: start, end_time: end, percent_limit: target },
    ]);
    const battery = await writeBatteryOptions(key, account, planBatteryOptions({ reserve, cutoff }));
    log(`givenergy: published slot 1 and the operating range to the portal (${calls} calls)`);
    return {
      ok: true,
      calls,
      written: ['Timed charge slot 1', ...battery.written.map((entry) => entry.field)],
      slot,
    };
  }

  /** How many API calls publishing will spend right now: one account lookup
      (none when it is cached) plus the preset and two settings writes. */
  function publishCost() {
    const key = apiKey();
    const cached = Boolean(key) && deviceCache.key === key && Date.now() - deviceCache.at < DEVICE_CACHE_MS;
    const blocked = allowance.until > Date.now();
    return {
      calls: (cached ? 0 : 1) + 3,
      blocked,
      resetsAt: blocked ? resetLabel(allowance.until) : '',
    };
  }

  /** The reset as a person reads it: a time today, or the date too. */
  function resetLabel(until) {
    const at = new Date(until);
    const time = at.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
    return at.toDateString() === new Date().toDateString()
      ? time
      : `${at.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} at ${time}`;
  }

  /* -------------------------------------------------------- tariffs and cost
     A tariff is a list of slots per direction: each slot has a time window, a
     rate and the usage in it, entered or read from the half-hourly flows.
     Nothing here fetches unless flowUsage runs, and a typo is refused before
     any request. */
  const DAY_MS = 24 * 60 * 60 * 1000;
  const MAX_TARIFF_SLOTS = 8;

  function dateOf(raw) {
    const text = String(raw || '').trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
    const at = new Date(`${text}T00:00:00Z`);
    return Number.isFinite(at.getTime()) ? at : null;
  }

  /** Minutes past midnight for an HH:MM time, or null when it is not one. */
  function clockMinutes(raw) {
    const text = String(raw === undefined || raw === null ? '' : raw).trim();
    if (!/^\d{1,2}:\d{2}$/.test(text)) return null;
    const [hours, minutes] = text.split(':').map(Number);
    if (hours > 23 || minutes > 59) return null;
    return hours * 60 + minutes;
  }

  function formatClock(minutes) {
    const hours = Math.floor(minutes / 60) % 24;
    const mins = minutes % 60;
    return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
  }

  /** A slot's window: no times, or a time equal to itself, is all day. */
  function slotWindow(slot) {
    const from = slot && slot.from ? clockMinutes(slot.from) : 0;
    const to = slot && slot.to ? clockMinutes(slot.to) : 0;
    if (from === null || to === null) return null;
    if (from === to) return { all: true, from: 0, to: 0 };
    return { all: false, from, to, minutes: (to - from + 1440) % 1440, overnight: from > to };
  }

  function windowLabel(window) {
    return window.all ? 'all day' : `${formatClock(window.from)} → ${formatClock(window.to)}`;
  }

  function inSlot(minutes, window) {
    if (window.all) return true;
    return window.overnight
      ? minutes >= window.from || minutes < window.to
      : minutes >= window.from && minutes < window.to;
  }

  function intervalsOf(window) {
    if (window.all) return [[0, 24 * 60]];
    return window.overnight ? [[window.from, 24 * 60], [0, window.to]] : [[window.from, window.to]];
  }

  function windowsOverlap(one, two) {
    return intervalsOf(one).some(([aStart, aEnd]) =>
      intervalsOf(two).some(([bStart, bEnd]) => aStart < bEnd && bStart < aEnd)
    );
  }

  /** One direction's slots, checked here so a typo cannot price a period. */
  function tariffSlots(list, label) {
    if (list === undefined || list === null) return [];
    if (!Array.isArray(list)) throw new Error(`${label} tariffs take a list of slots.`);
    if (list.length > MAX_TARIFF_SLOTS) {
      throw new Error(`${label} tariffs take at most ${MAX_TARIFF_SLOTS} slots.`);
    }
    let allDay = 0;
    const slots = list.map((raw, index) => {
      const slot = raw && typeof raw === 'object' ? raw : {};
      const window = slotWindow(slot);
      if (!window) {
        throw new Error(`${label} slot ${index + 1} needs both times as HH:MM, or no times for all day.`);
      }
      if (window.all) allDay += 1;
      const blank = slot.kwh === undefined || slot.kwh === null || String(slot.kwh).trim() === '';
      const name = slot.name === undefined || slot.name === null ? '' : String(slot.name).trim();
      if (name.length > 40) {
        throw new Error(`${label} slot ${index + 1} name takes at most 40 characters.`);
      }
      return {
        name,
        window,
        rate: requireRange(slot.pencePerKwh, 0, 1000, `${label} slot ${index + 1} rate (p/kWh)`),
        kwh: blank ? 0 : requireRange(slot.kwh, 0, 1000000, `${label} slot ${index + 1} usage (kWh)`),
      };
    });
    if (allDay > 1) throw new Error(`${label} tariffs can have only one all-day slot.`);
    if (allDay === 1 && slots.length > 1) {
      throw new Error(`${label} slots cannot mix an all-day slot with other slots.`);
    }
    for (let a = 0; a < slots.length; a += 1) {
      for (let b = a + 1; b < slots.length; b += 1) {
        if (windowsOverlap(slots[a].window, slots[b].window)) {
          throw new Error(`${label} slots ${a + 1} and ${b + 1} overlap; give each time to one slot.`);
        }
      }
    }
    return slots;
  }

  /** The cost of a period from the usage entered and the import and export
      tariffs; no request is made. */
  async function tariffCost(values) {
    const input = values && typeof values === 'object' ? values : {};
    const blank = (value) => value === undefined || value === null || String(value).trim() === '';
    const standing = blank(input.standingPencePerDay)
      ? 0
      : requireRange(input.standingPencePerDay, 0, 1000, 'Standing charge (p/day)');
    const imports = tariffSlots(input.import, 'Import');
    const exports = tariffSlots(input.export, 'Export');
    if (!imports.length) throw new Error('Give the import tariff at least one slot.');
    const from = dateOf(input.from);
    const to = dateOf(input.to);
    if (!from || !to) throw new Error('The period needs a from and a to date, as YYYY-MM-DD.');
    if (to < from) throw new Error('The period ends before it starts.');
    const days = Math.round((to - from) / DAY_MS) + 1;
    const round = (value) => Math.round(value * 100) / 100;
    const lines = (slots, totalKwh) =>
      slots.map((slot) => ({
        name: slot.name || '',
        label: slot.name || windowLabel(slot.window),
        window: windowLabel(slot.window),
        rate: slot.rate,
        kwh: round(slot.kwh),
        pence: round(slot.kwh * slot.rate),
        share: totalKwh > 0 ? Math.round((slot.kwh / totalKwh) * 100) : 0,
      }));
    const importedKwh = round(imports.reduce((total, slot) => total + slot.kwh, 0));
    const exportedKwh = round(exports.reduce((total, slot) => total + slot.kwh, 0));
    const importPence = round(imports.reduce((total, slot) => total + slot.kwh * slot.rate, 0));
    const exportPence = round(exports.reduce((total, slot) => total + slot.kwh * slot.rate, 0));
    const standingPence = round(days * standing);
    const totalPence = round(importPence + standingPence - exportPence);
    return {
      ok: true,
      days,
      importedKwh,
      exportedKwh,
      importPence,
      exportPence,
      standingPence,
      totalPence,
      totalPounds: round(totalPence / 100),
      effectivePencePerKwh: importedKwh > 0 ? round((importPence + standingPence) / importedKwh) : 0,
      from: String(input.from).trim(),
      to: String(input.to).trim(),
      standingPencePerDay: standing,
      importLines: lines(imports, importedKwh),
      exportLines: lines(exports, exportedKwh),
    };
  }

  /* ------------------------------------------------------ half-hourly flows
     Read the inverter's own energy flows for the period in one request: each
     half hour is priced by the slot that covers it, so the usage in every
     slot is real instead of entered. Any failure leaves the entered usage. */

  async function flowUsage(values) {
    const input = values && typeof values === 'object' ? values : {};
    /* The console's own log first: it costs nothing and needs no key. */
    const local = localUsage(input);
    if (local.complete) return local;
    /* The portal is free and needs no key, so it is tried before the cloud. */
    const viaPortal = await portalUsage(input);
    if (viaPortal) return viaPortal;
    try {
      return await flowUsageFromCloud(input);
    } catch (error) {
      if (local.points > 0) return local;
      throw error;
    }
  }

  async function flowUsageFromCloud(values) {
    requireAllowance('the half-hourly read');
    const key = requireKey();
    const input = values && typeof values === 'object' ? values : {};
    const from = dateOf(input.from);
    const to = dateOf(input.to);
    if (!from || !to) throw new Error('The half-hourly split needs a from and a to date, as YYYY-MM-DD.');
    if (to < from) throw new Error('The period ends before it starts.');
    const days = Math.round((to - from) / DAY_MS) + 1;
    if (days > 31) {
      throw new Error(
        `The half-hourly split covers at most 31 days per read (${days} asked); enter the usage by hand for a longer period.`
      );
    }
    const imports = tariffSlots(input.import, 'Import');
    const exports = tariffSlots(input.export, 'Export');
    if (!imports.length) {
      throw new Error('Give the import tariff a slot, so the flows have somewhere to land.');
    }
    const account = await resolveAccount(key);
    if (!account.ok) throw new Error(account.error);
    const reply = await post(key, `/inverter/${encodeURIComponent(account.serial)}/energy-flows`, {
      start_time: `${String(input.from).trim()} 00:00`,
      end_time: `${String(input.to).trim()} 23:59`,
      grouping: 0,
      types: [2, 3, 4, 6],
    });
    if (!reply.ok) throw new Error(describeFailure(reply));
    const refused = refusalOf(reply);
    if (refused) throw new Error(refused);
    const rows = reply.json && Array.isArray(reply.json.data) ? reply.json.data : [];
    if (!rows.length) {
      throw new Error('The inverter returned no half-hourly flows for that period; enter the usage by hand.');
    }
    const importKwh = imports.map(() => 0);
    const exportKwh = exports.map(() => 0);
    let importedKwh = 0;
    let exportedKwh = 0;
    let uncoveredKwh = 0;
    for (const row of rows) {
      const stamp = String((row && row.start_time) || '');
      const minutes = clockMinutes(stamp.slice(11, 16));
      if (minutes === null) continue;
      const flows = row && row.data && typeof row.data === 'object' ? row.data : {};
      const amount = (type) => (Number.isFinite(Number(flows[type])) ? Number(flows[type]) : 0);
      const imported = amount(3) + amount(4);
      if (imported > 0) {
        importedKwh += imported;
        const index = imports.findIndex((slot) => inSlot(minutes, slot.window));
        if (index === -1) uncoveredKwh += imported;
        else importKwh[index] += imported;
      }
      const exported = amount(2) + amount(6);
      if (exported > 0) {
        exportedKwh += exported;
        const index = exports.findIndex((slot) => inSlot(minutes, slot.window));
        if (index !== -1) exportKwh[index] += exported;
      }
    }
    if (importedKwh <= 0 && exportedKwh <= 0) {
      throw new Error('The half-hourly flows came back empty for that period; enter the usage by hand.');
    }
    const round = (value) => Math.round(value * 100) / 100;
    return {
      ok: true,
      days,
      points: rows.length,
      importKwh: importKwh.map(round),
      exportKwh: exportKwh.map(round),
      importedKwh: round(importedKwh),
      exportedKwh: round(exportedKwh),
      uncoveredKwh: round(uncoveredKwh),
    };
  }

  /* ------------------------------------------------------------ supplier
     The published tariffs come from the supplier's own open API: Octopus
     needs no key, so the supplier, its tariff list and the rates cost no
     GivEnergy call. The rates land in the slots and stay editable, and
     Save tariff stores them. */

  const SUPPLIERS = [
    { id: 'octopus', name: 'Octopus Energy', base: 'https://api.octopus.energy/v1' },
    /* EDF serves its prices as PDFs, not JSON: the published regional table
       is read from the tariff listing, and the rates stay editable. */
    { id: 'edf', name: 'EDF Energy', base: null },
  ];

  /** The EDF tariffs Helios can read, and the page each is published on. */
  const EDF_TARIFFS = [
    { code: 'EDF-STANDARD-VARIABLE', name: 'Standard Variable', slug: 'standard-variable' },
    { code: 'EDF-GOELECTRIC', name: 'GoElectric (off-peak 23:00–06:00)', slug: 'goelectric' },
    { code: 'EDF-SIMPLY-FIXED', name: 'Simply Fixed', slug: 'simply-fixed' },
    { code: 'EDF-SIMPLY-TRACKER', name: 'Simply Tracker', slug: 'simply-tracker' },
  ];
  const EDF_LISTING = 'https://selectra.co.uk/energy/providers/edf-energy/tariffs';
  /** The supply areas as EDF names them, against the region letters. */
  const EDF_AREAS = {
    eastern: 'A',
    eastmidlands: 'B',
    london: 'C',
    merseysideandnorthwales: 'D',
    westmidlands: 'E',
    northeast: 'F',
    northeastengland: 'F',
    northwest: 'G',
    northwestengland: 'G',
    southern: 'H',
    southernengland: 'H',
    southeast: 'J',
    southeastengland: 'J',
    southwest: 'K',
    southwestengland: 'K',
    northernscotland: 'L',
    northscotland: 'L',
    southernscotland: 'M',
    southscotland: 'M',
    southwales: 'N',
    yorkshire: 'P',
  };

  /** The suppliers Helios offers, and whether each can be read. */
  function suppliers() {
    return {
      ok: true,
      suppliers: SUPPLIERS.map(({ id, name }) => ({ id, name, open: true })),
    };
  }

  /** Strip a fragment of HTML down to its text. */
  function plainText(html) {
    return String(html)
      .replace(/<[^>]+>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&amp;/g, '&')
      .replace(/&#163;/g, '£')
      .replace(/\s+/g, ' ')
      .trim();
  }

  /** The tables of a page as rows of cell text: no dependency, one pass. */
  function tablesOf(html) {
    const tables = [];
    const tableRe = /<table[^>]*>([\s\S]*?)<\/table>/gi;
    let table;
    while ((table = tableRe.exec(String(html)))) {
      const rows = [];
      const rowRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
      let row;
      while ((row = rowRe.exec(table[1]))) {
        const cells = [];
        const cellRe = /<(?:th|td)[^>]*>([\s\S]*?)<\/(?:th|td)>/gi;
        let cell;
        while ((cell = cellRe.exec(row[1]))) cells.push(plainText(cell[1]));
        if (cells.length) rows.push(cells);
      }
      if (rows.length) tables.push(rows);
    }
    return tables;
  }

  const priceOf = (cell) => {
    const found = String(cell || '').match(/(\d+(?:\.\d+)?)\s*p/i);
    return found ? Number(found[1]) : null;
  };

  /** EDF's published table for one tariff and supply area. */
  async function edfRates(tariff, region) {
    const page = `${EDF_LISTING}/${tariff.slug}`;
    const reply = await http.request(page, {
      headers: { accept: 'text/html', 'user-agent': 'HeliosCommandCentre/1.0' },
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    if (!reply || !reply.ok) {
      throw new Error(`EDF's published prices could not be read (${(reply && (reply.error || reply.status)) || 'no reply'}).`);
    }
    const table = tablesOf(reply.body || '').find((rows) =>
      rows.some((cells) => cells.some((cell) => /p\/kwh/i.test(cell)))
    );
    if (!table) throw new Error(`EDF's published page for ${tariff.name} carried no rate table.`);
    const headers = table[0].map((cell) => cell.toLowerCase());
    const column = (needle) => headers.findIndex((cell) => cell.includes(needle));
    const unit = column('unit rate');
    const peak = column('peak rate');
    const offPeak = column('off-peak rate');
    const standing = column('standing charge');
    if (unit === -1 && (peak === -1 || offPeak === -1)) {
      throw new Error(`EDF's published page for ${tariff.name} had no rate Helios could read.`);
    }
    const row = table
      .slice(1)
      .find((cells) => EDF_AREAS[String(cells[0] || '').toLowerCase().replace(/[^a-z]/g, '')] === region);
    if (!row) throw new Error(`EDF's published table has no row for region ${region}.`);
    const slots =
      unit !== -1
        ? [{ from: '', to: '', pencePerKwh: priceOf(row[unit]) }]
        : [
            { from: '23:00', to: '06:00', pencePerKwh: priceOf(row[offPeak]) },
            { from: '06:00', to: '23:00', pencePerKwh: priceOf(row[peak]) },
          ];
    if (slots.some((slot) => slot.pencePerKwh === null || slot.pencePerKwh < 0)) {
      throw new Error(`EDF's published row for region ${region} had no price Helios could read.`);
    }
    return {
      ok: true,
      supplier: 'EDF Energy',
      region,
      code: tariff.code,
      source: page,
      slots,
      standingPencePerDay: standing === -1 ? null : priceOf(row[standing]),
    };
  }
  /** Octopus region letters, as the supplier publishes them. */
  const SUPPLIER_REGIONS = [
    ['A', 'Eastern England'],
    ['B', 'East Midlands'],
    ['C', 'London'],
    ['D', 'Merseyside and North Wales'],
    ['E', 'West Midlands'],
    ['F', 'North Eastern England'],
    ['G', 'North Western England'],
    ['H', 'Southern England'],
    ['J', 'South Eastern England'],
    ['K', 'South Western England'],
    ['L', 'Northern Scotland'],
    ['M', 'Southern Scotland'],
    ['N', 'South Wales'],
    ['P', 'Yorkshire'],
  ];

  function supplierOf(values) {
    const input = values && typeof values === 'object' ? values : {};
    const wanted = String(input.supplier || 'octopus').trim().toLowerCase();
    const supplier = SUPPLIERS.find(
      (entry) => entry.id === wanted || entry.name.toLowerCase() === wanted
    );
    if (!supplier) {
      throw new Error(`${input.supplier} publishes no open tariff Helios can read; Octopus Energy does.`);
    }
    const region = String(input.region || 'H').trim().toUpperCase();
    if (!SUPPLIER_REGIONS.some(([letter]) => letter === region)) {
      throw new Error('The region is one letter, A to P, as the supplier publishes it (H is Southern England).');
    }
    return { supplier, region };
  }

  /** The supplier's tariff list: the actual choice of tariff, sourced. */
  async function supplierTariffs(values) {
    const { supplier, region } = supplierOf(values);
    if (!supplier.base) {
      /* EDF's tariffs are named here and each one's rates are read from the
         page EDF publishes them on. */
      return {
        ok: true,
        supplier: { id: supplier.id, name: supplier.name },
        region,
        regions: SUPPLIER_REGIONS.map(([letter, name]) => ({ letter, name })),
        tariffs: EDF_TARIFFS.map(({ code, name }) => ({
          code,
          name,
          direction: 'import',
          variable: code.includes('VARIABLE') || code.includes('TRACKER'),
          green: false,
        })),
      };
    }
    const reply = await http.getJson(`${supplier.base}/products/?page_size=250`, {
      headers: { accept: 'application/json' },
      timeoutMs: REQUEST_TIMEOUT_MS,
    });
    if (!reply.ok) throw new Error(reply.error || `HTTP ${reply.status} from the supplier.`);
    const rows = reply.json && Array.isArray(reply.json.results) ? reply.json.results : [];
    const tariffs = rows
      .filter((product) => product && /^[A-Z0-9-]+$/i.test(String(product.code || '')))
      .map((product) => ({
        code: String(product.code),
        name: String(product.display_name || product.full_name || product.code),
        direction: String(product.direction || '').toLowerCase() === 'export' ? 'export' : 'import',
        variable: product.is_variable === true,
        green: product.is_green === true,
      }))
      .sort((one, two) => (one.name === two.name ? 0 : one.name < two.name ? -1 : 1));
    if (!tariffs.length) throw new Error('The supplier published no tariffs Helios could read.');
    return {
      ok: true,
      supplier: { id: supplier.id, name: supplier.name },
      region,
      regions: SUPPLIER_REGIONS.map(([letter, name]) => ({ letter, name })),
      tariffs,
    };
  }

  /** The tariff's published windows and prices: the newest day stands. */
  async function supplierRates(values) {
    const { supplier, region } = supplierOf(values);
    if (!supplier.base) {
      const asked = String((values && values.code) || '').trim().toUpperCase();
      const tariff = EDF_TARIFFS.find((entry) => entry.code === asked || entry.slug === asked.toLowerCase());
      if (!tariff) throw new Error('Pick one of EDF’s tariffs first.');
      return edfRates(tariff, region);
    }
    const code = String((values && values.code) || '').trim().toUpperCase();
    if (!/^[A-Z0-9-]+$/.test(code)) throw new Error('Pick one of the supplier’s tariffs first.');
    const tariffCode = `E-1R-${code}-${region}`;
    const reply = await http.getJson(
      `${supplier.base}/products/${encodeURIComponent(code)}/electricity-tariffs/${tariffCode}/standard-unit-rates/?page_size=100`,
      { headers: { accept: 'application/json' }, timeoutMs: REQUEST_TIMEOUT_MS }
    );
    if (!reply.ok) {
      throw new Error(
        reply.status === 404
          ? `The supplier published no rates for ${code} in region ${region}.`
          : reply.error || `HTTP ${reply.status} from the supplier.`
      );
    }
    const rows = reply.json && Array.isArray(reply.json.results) ? reply.json.results : [];
    if (!rows.length) throw new Error(`The supplier published no rates for ${code} in region ${region}.`);
    /* The supplier keeps every past period in the same list, so the day with
       the newest valid_from is the tariff as it stands: each of its rows
       names one window within a day and the price for it. */
    const stampOf = (row) => String((row && row.valid_from) || '');
    const dated = rows.filter(
      (row) => /^\d{4}-\d{2}-\d{2}T/.test(stampOf(row)) && finite(row && row.value_inc_vat) !== null
    );
    if (!dated.length) throw new Error(`The supplier published no window Helios could read for ${code}.`);
    const dayOf = (row) => stampOf(row).slice(0, 10);
    const latest = dated.reduce((newest, row) => (dayOf(row) > newest ? dayOf(row) : newest), '');
    const newest = new Map();
    for (const row of dated) {
      if (dayOf(row) !== latest) continue;
      const from = clockMinutes(stampOf(row).slice(11, 16));
      const to = row && row.valid_to ? clockMinutes(String(row.valid_to).slice(11, 16)) : null;
      const price = finite(row && row.value_inc_vat);
      if (from === null || price === null || price < 0) continue;
      const key = `${from}|${to}`;
      const known = newest.get(key);
      if (!known || stampOf(row) > known.valid) {
        newest.set(key, {
          valid: stampOf(row),
          from: formatClock(from),
          to: to === null ? '' : formatClock(to),
          pencePerKwh: Math.round(price * 100) / 100,
        });
      }
    }
    const windows = Array.from(newest.values()).sort((one, two) =>
      one.from < two.from ? -1 : one.from > two.from ? 1 : 0
    );
    if (!windows.length) throw new Error(`The supplier published no window Helios could read for ${code}.`);
    /* The windows fill the tariff only when together they cover the whole
       day; otherwise it is one rate, so it becomes one all-day slot at the
       newest published price. */
    const covered = windows.reduce((total, window) => {
      const span = slotWindow(window);
      return total + (span ? (span.all ? 1440 : span.minutes) : 0);
    }, 0);
    if (covered !== 1440 && windows.length > 1) {
      throw new Error(
        `${code} published ${windows.length} windows for ${latest}, not the whole day; Helios prices whole days. Enter the rates by hand.`
      );
    }
    const priced = windows.reduce((best, window) => (window.valid > best.valid ? window : best), windows[0]);
    /* A window that is the whole day is written as empty times, the shape
       the editor and today's readings treat as all day. */
    const cleaned = (window) => {
      const span = slotWindow(window);
      return span && span.all ? { from: '', to: '' } : { from: window.from, to: window.to };
    };
    const slots =
      covered === 1440
        ? windows.map((window) => Object.assign(cleaned(window), { pencePerKwh: window.pencePerKwh }))
        : [{ from: '', to: '', pencePerKwh: priced.pencePerKwh }];
    if (slots.length > MAX_TARIFF_SLOTS) {
      throw new Error(
        `${code} prices ${slots.length} windows a day; Helios prices at most ${MAX_TARIFF_SLOTS}. Enter the rates by hand.`
      );
    }
    return { ok: true, supplier: supplier.name, region, code, slots };
  }

  /** The serial the portal route needs, from either reading. */
  function rememberSerial(inverter) {
    const serial = inverter && typeof inverter === 'object' ? inverter.serial : inverter;
    if (serial && typeof serial === 'string') lastSerial = serial.trim();
  }

  /**
   * The split by slot from the portal's own internal API, which the portal panel
   * is already signed in to: no token, no allowance. The portal answers each
   * day with minute rows of cumulative counters, so the change between two rows
   * is the usage of the half hour it fell in. Null when the portal cannot
   * answer, so the cloud read can still be tried.
   */
  async function portalUsage(values) {
    if (!portal) return null;
    const input = values && typeof values === 'object' ? values : {};
    const from = dateOf(input.from);
    const to = dateOf(input.to);
    if (!from || !to) return null;
    const imports = tariffSlots(input.import, 'Import');
    const exportsNow = tariffSlots(input.export, 'Export');
    if (!imports.length) return null;
    const serial = lastSerial || '';
    if (!serial) return null;
    const days = Math.round((to - from) / DAY_MS) + 1;
    const importKwh = imports.map(() => 0);
    const exportKwh = exportsNow.map(() => 0);
    let importedKwh = 0;
    let exportedKwh = 0;
    let uncoveredKwh = 0;
    let points = 0;
    for (let offset = 0; offset < days; offset += 1) {
      const date = new Date(from.getTime() + offset * DAY_MS).toISOString().slice(0, 10);
      let rows;
      try {
        rows = await portal.data({ serial, date });
      } catch (error) {
        log(`givenergy: the portal read fell back (${error.message})`);
        return null;
      }
      if (!rows.length) return null;
      rows = rows.slice().sort((a, b) => String(a.time || '').localeCompare(String(b.time || '')));
      let previous = null;
      for (const row of rows) {
        const imported = Number(row && row.imported);
        const exported = Number(row && row.exported);
        const minutes = clockMinutes(String((row && row.time) || '').slice(11, 16));
        if (previous && minutes !== null && Number.isFinite(imported) && Number.isFinite(exported)) {
          const gainedImport = imported - previous.imported;
          const gainedExport = exported - previous.exported;
          if (gainedImport >= 0 && gainedExport >= 0) {
            points += 1;
            if (gainedImport > 0) {
              importedKwh += gainedImport;
              const index = imports.findIndex((slot) => inSlot(minutes, slot.window));
              if (index === -1) uncoveredKwh += gainedImport;
              else importKwh[index] += gainedImport;
            }
            if (gainedExport > 0) {
              exportedKwh += gainedExport;
              const index = exportsNow.findIndex((slot) => inSlot(minutes, slot.window));
              if (index !== -1) exportKwh[index] += gainedExport;
            }
          }
        }
        previous = { imported, exported };
      }
    }
    const rounded = (value) => Math.round(value * 100) / 100;
    return {
      ok: true,
      source: 'portal',
      days,
      points,
      importKwh: importKwh.map(rounded),
      exportKwh: exportKwh.map(rounded),
      importedKwh: rounded(importedKwh),
      exportedKwh: rounded(exportedKwh),
      uncoveredKwh: rounded(uncoveredKwh),
      complete: true,
      coverage: [],
      note: 'Read from the GivEnergy portal with its own sign-in: no token, no call.',
    };
  }

  /** One LAN reading's today totals go into the half-hourly log. */
  function recordLocalSample(today) {
    if (!today || !usage) return false;
    try {
      return usage.record({ at: new Date(), gridImport: today.gridImport, gridExport: today.gridExport });
    } catch (error) {
      log(`givenergy: usage sample skipped (${error.message})`);
      return false;
    }
  }

  /** One sample for the half-hourly log: LAN only, so no token and no call. */
  async function sampleLocal() {
    const host = localHostSetting();
    if (!host) return { ok: false, error: 'No inverter address is set, so the console cannot sample it.' };
    const local = await localReader.readLocal({ host, log });
    if (!local.ok || !local.today) return { ok: false, error: local.error || 'The inverter sent no today totals.' };
    return { ok: true, recorded: recordLocalSample(local.today), today: local.today, host };
  }

  /**
   * The split by slot from the console's own half-hourly log: every LAN reading
   * since the day began, so it costs nothing. Days the log never saw are
   * reported as partial rather than filled with a guess.
   */
  function localUsage(values) {
    const input = values && typeof values === 'object' ? values : {};
    /* The log's days are local calendar days, the same day the inverter's
       counters belong to, so the dates are read in local time here too. */
    const dayStart = (raw) => {
      const text = String(raw || '').trim();
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return null;
      const at = new Date(Number(text.slice(0, 4)), Number(text.slice(5, 7)) - 1, Number(text.slice(8, 10)));
      return Number.isFinite(at.getTime()) ? at : null;
    };
    const start = dayStart(input.from);
    const end = dayStart(input.to);
    if (!start || !end) throw new Error('The split by slot needs a from and a to date, as YYYY-MM-DD.');
    const days = Math.round((end - start) / DAY_MS) + 1;
    if (days < 1) throw new Error('The period ends before it starts.');
    if (days > 31) {
      throw new Error(`The split by slot covers at most 31 days at a time (${days} asked); narrow the period.`);
    }
    const imports = tariffSlots(input.import, 'Import');
    const exportsNow = tariffSlots(input.export, 'Export');
    if (!imports.length) throw new Error('Give the import tariff a slot, so the usage has somewhere to land.');
    const importKwh = imports.map(() => 0);
    const exportKwh = exportsNow.map(() => 0);
    let importedKwh = 0;
    let exportedKwh = 0;
    let uncoveredKwh = 0;
    let points = 0;
    const coverage = [];
    for (let offset = 0; offset < days; offset += 1) {
      const date = dayOf(new Date(start.getFullYear(), start.getMonth(), start.getDate() + offset));
      coverage.push(Object.assign({ date }, usage.coverage(date)));
      for (const half of usage.halfHours(date)) {
        if (!half.known) continue;
        points += 1;
        const minutes = clockMinutes(half.from);
        if (minutes === null) continue;
        if (half.importKwh > 0) {
          importedKwh += half.importKwh;
          const index = imports.findIndex((slot) => inSlot(minutes, slot.window));
          if (index === -1) uncoveredKwh += half.importKwh;
          else importKwh[index] += half.importKwh;
        }
        if (half.exportKwh > 0) {
          exportedKwh += half.exportKwh;
          const index = exportsNow.findIndex((slot) => inSlot(minutes, slot.window));
          if (index !== -1) exportKwh[index] += half.exportKwh;
        }
      }
    }
    const pence = (value) => Math.round(value * 100) / 100;
    const short = coverage.filter((day) => day.share < 0.995).map((day) => day.date);
    const complete = points > 0 && !short.length;
    const missingKwh = coverage.reduce((sum, day) => {
      if (day.totalKwh === null || day.totalKwh === undefined) return sum;
      return sum + Math.max(0, Number(day.totalKwh) - Number(day.importedKwh));
    }, 0);
    return {
      ok: true,
      source: 'local',
      days,
      points,
      importKwh: importKwh.map(pence),
      exportKwh: exportKwh.map(pence),
      importedKwh: pence(importedKwh),
      exportedKwh: pence(exportedKwh),
      uncoveredKwh: pence(uncoveredKwh),
      complete,
      coverage,
      note: complete
        ? 'Read from the inverter over the LAN: no cloud call, no key.'
        : `The console's own log covers ${short.join(', ') || 'part'} only — ${pence(missingKwh)} kWh of the inverter's day was not seen. The cloud read fills the rest after the allowance resets.`,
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
      rememberSerial(local.inverter);
      recordLocalSample(local.today);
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
      lastSerial = serial;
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

  return {
    id: 'givenergy',
    keyStatus,
    saveKey,
    verifyKey,
    clearKey,
    read,
    controlState,
    savePreset,
    setSolarCharging,
    evCommand,
    saveBatteryOptions,
    localControl,
    confirmLocalControl,
    enableLocalControl,
    localSaveCharge,
    localSaveBattery,
    publishSettings,
    publishCost,
    tariffCost,
    flowUsage,
    localUsage,
    portalUsage,
    sampleLocal,
    supplierTariffs,
    supplierRates,
    suppliers,
  };
}

module.exports = { createGivEnergyClient, mapEVChargerStatus, API_BASE, SECRET_ID };
