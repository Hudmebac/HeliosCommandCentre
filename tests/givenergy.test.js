'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createGivEnergyClient, mapEVChargerStatus } = require('../src/main/givenergy');

/* The real client prefers the LAN inverter; these tests exercise the cloud path. */
const noLocal = { readLocal: async () => ({ ok: false, error: 'no local inverter in this test' }) };

function secretStore(initial) {
  let value = initial || null;
  return {
    available: () => true,
    diagnose: () => ({ encryptionAvailable: true, backend: 'Windows DPAPI (safeStorage)', entries: value ? 1 : 0 }),
    get: () => value,
    set: (label, secret) => {
      value = secret;
      return { id: 'givenergy-api-key', label, updatedAt: '2026-12-03T20:00:00.000Z' };
    },
    remove: () => {
      const had = Boolean(value);
      value = null;
      return had;
    },
    store: (next) => {
      value = next;
    },
  };
}

/** Fake cloud: routes match on the pathname, and every call is recorded. */
function cloud(routes) {
  const calls = [];
  const requests = [];
  return {
    calls,
    requests,
    async getJson(url, options) {
      calls.push(url);
      requests.push({
        url,
        method: (options && options.method) || 'GET',
        body: options && options.body !== undefined && options.body !== null ? String(options.body) : null,
      });
      const route = routes.find((entry) => url.includes(entry.match));
      if (!route) return { ok: false, status: 404, error: `HTTP 404 from ${url}`, json: null };
      if (typeof route.status === 'number' && route.status !== 200) {
        return {
          ok: false,
          status: route.status,
          error: `HTTP ${route.status} from ${url}`,
          json: null,
          headers: route.headers || {},
          body: route.body || '',
        };
      }
      const json = typeof route.json === 'function' ? route.json(url, options) : route.json;
      return { ok: true, status: 200, json };
    },
  };
}

function account(overrides) {
  return Object.assign(
    {
      devices: {
        data: [
          {
            serial_number: 'DONGLE1',
            inverter: {
              serial: 'SA1234',
              info: { model: 'Gen1 Hybrid 3.6', battery: { nominal_capacity: 160, nominal_voltage: 51.2 } },
            },
          },
        ],
        links: { next: null },
      },
      system: {
        data: {
          consumption: 800,
          solar: { power: 1200 },
          grid: { power: -500 },
          battery: { power: 0, percent: 74 },
          time: '2026-12-03T20:00:00Z',
        },
      },
      meter: {
        data: {
          today: {
            solar: 4.123,
            consumption: 6.05,
            grid: { import: 2.2, export: 0.3 },
            battery: { charge: 1.4, discharge: 0 },
            ac_charge: 0.5,
          },
        },
      },
      chargers: { data: [{ uuid: 'ev-1', status: 'charging' }] },
      chargerStatus: { data: { status: 'charging', charge_session: { power: 7200, kwh_delivered: 3.4 } } },
    },
    overrides || {}
  );
}

function routesFor(data) {
  return [
    { match: '/ev-charger/ev-1/status', json: data.chargerStatus },
    { match: '/ev-charger', json: data.chargers },
    { match: '/meter-data/latest', json: data.meter },
    { match: '/system-data/latest', json: data.system },
    { match: '/communication-device', json: data.devices },
  ];
}

test('without a key nothing is requested and the error says what to do', async () => {
  const http = cloud([]);
  const client = createGivEnergyClient({ secrets: secretStore(), http, log: () => {}, local: noLocal });
  const result = await client.read();
  assert.equal(result.ok, false);
  assert.equal(result.configured, false);
  assert.match(result.error, /API key/i);
  assert.deepEqual(http.calls, []);
  assert.equal(client.keyStatus().configured, false);
});

test('real-time metrics are derived like the HeliosControl dashboard', async () => {
  const http = cloud(routesFor(account()));
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });
  const result = await client.read();

  assert.equal(result.ok, true);
  assert.equal(result.readOnly, true);
  assert.equal(result.inverter.serial, 'SA1234');
  assert.equal(result.solar.kw, 1.2);
  assert.equal(result.home.kw, 0.8);
  // Grid power is negative while importing; the displayed figure is unsigned.
  assert.equal(result.grid.flow, 'importing');
  assert.equal(result.grid.kw, 0.5);
  // The API reported 0 W, so the balance (800 - 1200 - 500) decides: charging.
  assert.equal(result.battery.flow, 'charging');
  assert.equal(result.battery.kw, -0.9);
  assert.equal(result.battery.percent, 74);
  assert.equal(result.battery.capacityKWh, 8.19);
  assert.equal(result.battery.energyKWh, 6.06);
  assert.equal(result.today.solar, 4.12);
  assert.equal(result.today.gridImport, 2.2);
  assert.equal(result.ev.status, 'Charging');
  assert.equal(result.ev.kw, 7.2);
  assert.equal(result.ev.sessionKwh, 3.4);
  assert.equal(result.ev.todayKwh, 0.5);
  assert.deepEqual(result.alerts, []);
});

test('heavy grid import raises the same alert threshold as HeliosControl', async () => {
  const data = account();
  data.system.data.grid.power = -3200;
  data.system.data.battery.power = 2500;
  const http = cloud(routesFor(data));
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });
  const result = await client.read();

  assert.equal(result.ok, true);
  assert.equal(result.grid.kw, 3.2);
  assert.equal(result.alerts.length, 1);
  assert.match(result.alerts[0].message, /3\.2 kW/);
  assert.equal(result.battery.flow, 'discharging');
});

test('a rejected key is reported as such, not as an empty dashboard', async () => {
  const http = cloud([{ match: '/communication-device', status: 401 }]);
  const client = createGivEnergyClient({ secrets: secretStore('stale-key-with-permissions'), http, log: () => {}, local: noLocal });
  const result = await client.read();

  assert.equal(result.ok, false);
  assert.equal(result.configured, true);
  assert.match(result.error, /HTTP 401/);
  assert.match(result.error, /scopes/);
});

test('missing meter data degrades to empty totals instead of failing', async () => {
  const data = account();
  const http = cloud(routesFor(data).filter((route) => !route.match.includes('meter-data')));
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });
  const result = await client.read();

  assert.equal(result.ok, true);
  assert.equal(result.solar.kw, 1.2);
  assert.equal(result.today.solar, undefined);
});

test('device pagination follows links.next within the API host', async () => {
  const data = account();
  data.devices = (url) =>
    url.includes('page=2')
      ? { data: [], links: { next: null } }
      : {
          data: [{ serial_number: 'OTHER', inverter: {} }],
          links: { next: 'https://api.givenergy.cloud/v1/communication-device?page=2' },
        };
  const http = cloud([
    { match: '/ev-charger/ev-1/status', json: data.chargerStatus },
    { match: '/ev-charger', json: data.chargers },
    { match: '/meter-data/latest', json: data.meter },
    { match: '/system-data/latest', json: data.system },
    { match: '/communication-device', json: (url) => data.devices(url) },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });
  const result = await client.read();

  // No inverter anywhere: the message names how many devices were checked.
  assert.equal(result.ok, false);
  assert.match(result.error, /checked 1 communication device/);
  assert.equal(http.calls.filter((url) => url.includes('/communication-device')).length, 2);
});

test('saveKey normalises the paste and lets the cloud judge the token', async () => {
  const store = secretStore();
  const rejecting = cloud([{ match: '/communication-device', status: 401 }]);
  const client = createGivEnergyClient({ secrets: store, http: rejecting, log: () => {}, local: noLocal });

  await assert.rejects(() => client.saveKey('   '), /Paste the GivEnergy API key/);
  await assert.rejects(() => client.saveKey('a'.repeat(9000)), /far longer than a GivEnergy token/);
  // A rejected token is still stored, marked unverified: a 429 or an offline
  // cloud must never cost the user their paste.
  const unverified = await client.saveKey('nope');
  assert.equal(unverified.ok, true);
  assert.equal(unverified.verified, false);
  assert.match(unverified.verification, /HTTP 401/);
  assert.equal(store.get(), 'nope');
  assert.equal(client.keyStatus().configured, true);

  const verifiedNow = await client.verifyKey();
  assert.equal(verifiedNow.verified, false);
  assert.match(verifiedNow.error, /HTTP 401/);
  assert.equal(client.clearKey().configured, false);

  const accepting = cloud(routesFor(account()));
  const good = createGivEnergyClient({ secrets: store, http: accepting, log: () => {}, local: noLocal });
  // Real tokens are long, and the portal can hand back a prefix or a wrapped line.
  const token = 'a1b2c3d4e5f6'.repeat(150);
  assert.ok(token.length > 512);
  const saved = await good.saveKey(`  Bearer ${token}\r\n  `);
  assert.equal(saved.ok, true);
  assert.equal(store.get(), token);
  assert.equal(good.keyStatus().configured, true);
  assert.equal(good.clearKey().configured, false);
  assert.ok(accepting.calls.every((url) => url.startsWith('https://api.givenergy.cloud/v1/')));
});

test('EV charger status wording matches the portal', () => {
  assert.equal(mapEVChargerStatus('available'), 'Disconnected');
  assert.equal(mapEVChargerStatus('CHARGING'), 'Charging');
  assert.equal(mapEVChargerStatus('suspendedevse'), 'Paused (charger)');
  assert.equal(mapEVChargerStatus('plugged_in_not_charging'), 'Idle / connected');
  assert.equal(mapEVChargerStatus(null), 'Status unknown');
});

test('a rejected token stays unconfirmed after a restart', async () => {
  const state = { ui: {} };
  const appStore = {
    get: () => state,
    update: (mutator) => {
      mutator(state);
      return state;
    },
  };
  const secrets = secretStore();
  const rejecting = cloud([{ match: '/communication-device', status: 401 }]);
  const client = createGivEnergyClient({ secrets, http: rejecting, log: () => {}, local: noLocal, store: appStore });

  const saved = await client.saveKey('key-with-full-permissions');
  assert.equal(saved.ok, true);
  assert.equal(saved.verified, false);
  assert.equal(state.ui.givenergyKeyVerification.verified, false);

  // A restart builds a new client over the same app state: the verdict survives.
  const restarted = createGivEnergyClient({ secrets, http: rejecting, log: () => {}, local: noLocal, store: appStore });
  const status = restarted.keyStatus();
  assert.equal(status.configured, true);
  assert.equal(status.verification.verified, false);
  assert.match(status.verification.detail, /HTTP 401/);
});

test('a rate limit while saving does not mark the token rejected', async () => {
  const state = { ui: {} };
  const appStore = {
    get: () => state,
    update: (mutator) => {
      mutator(state);
      return state;
    },
  };
  const limited = cloud([{ match: '/communication-device', status: 429 }]);
  const client = createGivEnergyClient({ secrets: secretStore(), http: limited, log: () => {}, local: noLocal, store: appStore });

  const saved = await client.saveKey('key-with-full-permissions');
  assert.equal(saved.ok, true);
  assert.equal(saved.verified, false);
  assert.match(saved.verification, /HTTP 429/);
  // A 429 says nothing about the token, so no verdict is recorded.
  assert.equal(state.ui.givenergyKeyVerification, undefined);
});

test('a schedule is checked before the cloud is asked anything', async () => {
  const http = cloud([{ match: '/communication-device', json: account().devices }]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });
  await assert.rejects(
    () => client.savePreset('timed-charge', { enabled: true, slots: [{ start_time: '25:00', end_time: '04:30', percent_limit: 100 }] }),
    /HH:MM/
  );
  await assert.rejects(
    () => client.savePreset('timed-charge', { enabled: true, slots: [{ start_time: '01:00', end_time: '01:00', percent_limit: 100 }] }),
    /same time/
  );
  await assert.rejects(
    () => client.savePreset('timed-charge', { enabled: true, slots: [{ start_time: '01:00', end_time: '04:30', percent_limit: 150 }] }),
    /between 4 and 100/
  );
  await assert.rejects(() => client.savePreset('unknown-schedule', { enabled: true, slots: [] }), /Unknown schedule/);
  assert.equal(http.calls.length, 0);
});

test('a saved schedule posts its enabled slots to the inverter preset', async () => {
  const http = cloud([
    { match: '/presets/timed-charge', json: { data: { name: 'Timed Charge', value: { enabled: true, slots: [] } } } },
    { match: '/communication-device', json: account().devices },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });
  const slots = [{ start_time: '00:30', end_time: '04:30', percent_limit: 80 }];
  const result = await client.savePreset('timed-charge', { enabled: true, slots });
  assert.equal(result.enabled, true);
  assert.equal(result.slots.length, 1);

  const post = http.requests.find((entry) => entry.method === 'POST');
  assert.match(post.url, /\/inverter\/SA1234\/presets\/timed-charge$/);
  assert.deepEqual(JSON.parse(post.body), { enabled: true, slots });
});

test('an EV command is checked and only the allowlist is accepted', async () => {
  const http = cloud([
    { match: '/commands/start-charge', json: { data: { success: true, message: 'Charge started' } } },
    { match: '/ev-charger', json: { data: [{ uuid: 'ev-1', status: 'charging' }] } },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });

  await assert.rejects(() => client.evCommand('unlock-cable'), /Unknown EV command/);
  await assert.rejects(() => client.evCommand('adjust-charge-power-limit', { limit: 40 }), /between 6 and 32/);
  await assert.rejects(() => client.evCommand('set-session-energy-limit', { limit: 0 }), /between 0.1 and 250/);
  assert.equal(http.calls.length, 0);

  const result = await client.evCommand('start-charge');
  assert.equal(result.message, 'Charge started');
  const post = http.requests.find((entry) => entry.method === 'POST');
  assert.match(post.url, /\/ev-charger\/ev-1\/commands\/start-charge$/);
});

test('solar charging writes setting 106 as 2 or 0', async () => {
  const http = cloud([
    { match: '/settings/106/write', json: { data: { success: true } } },
    { match: '/communication-device', json: account().devices },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });

  await client.setSolarCharging(true);
  await client.setSolarCharging(false);
  const writes = http.requests.filter((entry) => entry.method === 'POST');
  assert.equal(writes.length, 2);
  assert.match(writes[0].url, /\/inverter\/SA1234\/settings\/106\/write$/);
  assert.deepEqual(JSON.parse(writes[0].body), { value: 2 });
  assert.deepEqual(JSON.parse(writes[1].body), { value: 0 });
});

test('control says what to do without a token', async () => {
  const client = createGivEnergyClient({ secrets: secretStore(), http: cloud([]), log: () => {}, local: noLocal });
  await assert.rejects(() => client.controlState(), /paste it in this view/);
  await assert.rejects(() => client.savePreset('timed-charge', { enabled: true, slots: [] }), /paste it in this view/);
  await assert.rejects(() => client.evCommand('start-charge'), /paste it in this view/);
});

test('the battery options read reserve, powers and cutoff by setting id', async () => {
  const http = cloud([
    { match: '/settings/71/read', json: { data: { value: 10 } } },
    { match: '/settings/72/read', json: { data: { value: 2600 } } },
    { match: '/settings/73/read', json: { data: { value: 2600 } } },
    { match: '/settings/75/read', json: { data: { value: 5 } } },
    { match: '/communication-device', json: account().devices },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });

  const state = await client.controlState('battery');
  assert.equal(state.section, 'battery');
  const byField = Object.fromEntries(state.options.map((option) => [option.field, option]));
  assert.equal(byField.reserve.value, 10);
  assert.equal(byField.reserve.id, 71);
  assert.equal(byField.chargePower.value, 2600);
  assert.equal(byField.chargePower.id, 72);
  assert.equal(byField.dischargePower.value, 2600);
  assert.equal(byField.cutoff.value, 5);
  assert.equal(byField.cutoff.id, 75);
});

test('battery options are checked before any write', async () => {
  const http = cloud([{ match: '/communication-device', json: account().devices }]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });

  await assert.rejects(() => client.saveBatteryOptions({}), /change a battery option/);
  await assert.rejects(() => client.saveBatteryOptions({ reserve: 2 }), /between 4 and 100/);
  await assert.rejects(() => client.saveBatteryOptions({ cutoff: 150 }), /between 4 and 100/);
  await assert.rejects(() => client.saveBatteryOptions({ nope: 5 }), /Unknown battery option/);
  assert.equal(http.calls.length, 0);
});

test('battery options write only the changed settings', async () => {
  const http = cloud([
    { match: '/settings/71/write', json: { data: { success: true } } },
    { match: '/settings/72/write', json: { data: { success: true } } },
    { match: '/communication-device', json: account().devices },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });

  const result = await client.saveBatteryOptions({ reserve: 20, chargePower: 2600.4 });
  assert.equal(result.written.length, 2);
  assert.deepEqual(result.written, [
    { field: 'reserve', value: 20 },
    { field: 'chargePower', value: 2600 },
  ]);
  const writes = http.requests.filter((entry) => entry.method === 'POST');
  assert.equal(writes.length, 2);
  assert.match(writes[0].url, /\/inverter\/SA1234\/settings\/71\/write$/);
  assert.deepEqual(JSON.parse(writes[0].body), { value: 20 });
  assert.match(writes[1].url, /\/settings\/72\/write$/);
  assert.deepEqual(JSON.parse(writes[1].body), { value: 2600 });
});

test('schedules load without touching the EV charger', async () => {
  const http = cloud([
    { match: '/presets/timed-charge', json: { data: { name: 'Timed Charge', value: { enabled: true, slots: [{ start_time: '23:00', end_time: '06:00', percent_limit: 100 }] } } } },
    { match: '/presets/timed-discharge', json: { data: { name: 'Timed Discharge', value: { enabled: false, slots: [] } } } },
    { match: '/presets/timed-export', json: { data: { name: 'Timed Export', value: { enabled: false, slots: [] } } } },
    { match: '/settings/106/read', json: { data: { value: 2 } } },
    { match: '/communication-device', json: account().devices },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });

  const state = await client.controlState('schedules');
  assert.equal(state.section, 'schedules');
  assert.equal(state.solarCharging.enabled, true);
  const charge = state.presets.find((preset) => preset.presetId === 'timed-charge');
  assert.equal(charge.enabled, true);
  assert.deepEqual(charge.slots, [{ start_time: '23:00', end_time: '06:00', percent_limit: 100 }]);
  assert.ok(!http.calls.some((url) => url.includes('/ev-charger')));
});

test('a preset write that answers success:false is not reported as saved', async () => {
  const http = cloud([
    { match: '/presets/timed-charge', json: { data: { success: false, message: 'Inverter is offline' } } },
    { match: '/communication-device', json: account().devices },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });
  await assert.rejects(
    () => client.savePreset('timed-charge', { enabled: true, slots: [] }),
    /did not accept the timed-charge schedule: Inverter is offline/
  );
});

test('a setting write that answers success:false is not reported as done', async () => {
  const http = cloud([
    { match: '/settings/106/write', json: { data: { success: false, message: 'Solar charging is locked' } } },
    { match: '/communication-device', json: account().devices },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });
  await assert.rejects(() => client.setSolarCharging(true), /did not accept solar charging: Solar charging is locked/);
});

test('a refused battery option names what was already written', async () => {
  const http = cloud([
    { match: '/settings/71/write', json: { data: { success: true } } },
    { match: '/settings/72/write', json: { data: { success: false, message: 'Above the inverter limit' } } },
    { match: '/communication-device', json: account().devices },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });
  await assert.rejects(
    () => client.saveBatteryOptions({ reserve: 20, chargePower: 2600 }),
    /Battery charge power \(W\) was not written: Above the inverter limit \(already written: Battery reserve \(%\) = 20\)/
  );
});

test('an operating range with reserve above cutoff is rejected before writing', async () => {
  const http = cloud([{ match: '/communication-device', json: account().devices }]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });

  await assert.rejects(
    () => client.saveBatteryOptions({ reserve: 20, cutoff: 10 }),
    /reserve \(20%\) is above cutoff \(10%\)/
  );
  assert.equal(http.calls.length, 0);
});

test('an operating range with reserve at or below cutoff is written', async () => {
  const http = cloud([
    { match: '/settings/71/write', json: { data: { success: true } } },
    { match: '/settings/75/write', json: { data: { success: true } } },
    { match: '/communication-device', json: account().devices },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });

  const result = await client.saveBatteryOptions({ reserve: 10, cutoff: 20 });
  assert.deepEqual(result.written, [
    { field: 'reserve', value: 10 },
    { field: 'cutoff', value: 20 },
  ]);
});

test('a 429 repeats the allowance the API names and when it resets', async () => {
  const http = cloud([
    {
      match: '/communication-device',
      status: 429,
      headers: { 'retry-after': '8736', 'x-ratelimit-limit': '48' },
      body: JSON.stringify({
        message:
          "You've used today's fair usage allowance of 48 calls on your personal API keys. It resets at midnight UK time.",
      }),
    },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });

  const reading = await client.read();
  assert.equal(reading.ok, false);
  assert.match(reading.error, /HTTP 429/);
  assert.match(reading.error, /fair usage allowance of 48 calls/);
  assert.match(reading.error, /resets in 2 hours/);

  await assert.rejects(() => client.controlState('battery'), /fair usage allowance of 48 calls/);
});

/** A local reader that answers from a fixed control block and records writes. */
function localWriter(control, extra) {
  const writes = [];
  return Object.assign(
    {
      writes,
      CONTROL_REGISTERS: {
        chargeSlot1: { start: 94, end: 95 },
        chargeSlot2: { start: 31, end: 32 },
        dischargeSlot1: { start: 56, end: 57 },
        dischargeSlot2: { start: 44, end: 45 },
        enableCharge: 96,
        enableDischarge: 59,
        batteryReserve: 110,
        batteryCutoff: 114,
        chargeTargetSoc: 116,
        batteryCapacityAh: 55,
        chargeRate: 111,
        dischargeRate: 112,
      },
      timeToRegister: (text) => {
        if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(String(text))) return null;
        return Number(String(text).slice(0, 2)) * 100 + Number(String(text).slice(3, 5));
      },
      readControlRegisters: async () => ({ ok: true, inverter: 'FA2411G150', control }),
      setRegister: async (host, options) => {
        writes.push({ host, register: options.register, value: options.value });
        return { ok: true, register: options.register, value: options.value, actual: options.value };
      },
    },
    extra || {}
  );
}

const KNOWN_BLOCK = {
  chargeSlot1: { start: '23:00', end: '06:00', startRaw: 2300, endRaw: 600 },
  chargeSlot2: { start: '00:01', end: '00:04', startRaw: 1, endRaw: 4 },
  dischargeSlot1: { start: '19:30', end: '20:30', startRaw: 1930, endRaw: 2030 },
  dischargeSlot2: { start: '00:00', end: '00:00', startRaw: 0, endRaw: 0 },
  enableCharge: true,
  enableDischarge: false,
  batteryReserve: 4,
  batteryCutoff: 4,
  chargeTargetSoc: 100,
  batteryCapacityAh: 372,
  chargeRate: 19,
  dischargeRate: 19,
};

function localState(record) {
  const state = { ui: { givenergyLocalHost: '192.168.0.253', givenergyLocalControl: record || null } };
  return { state, store: { get: () => state, update: (mutator) => { mutator(state); return state; } } };
}

test('local control matches the known Timed Charge before anything is written', async () => {
  const { store } = localState();
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http: cloud([]), local: localWriter(KNOWN_BLOCK), store, log: () => {} });

  const state = await client.localControl();
  assert.equal(state.knownMatch, true);
  assert.equal(state.control.chargeSlot1.start, '23:00');
  assert.equal(state.control.chargeSlot1.end, '06:00');

  const verified = await client.verifyLocalControl();
  assert.equal(verified.record.verified, true);
  assert.equal(verified.record.enabled, false);
  // A cloud call was never needed for any of this.
  assert.equal(cloud([]).calls.length, 0);
});

test('a register block that is not the known charge refuses verification', async () => {
  const { store } = localState();
  const shifted = Object.assign({}, KNOWN_BLOCK, {
    chargeSlot1: { start: '23:00', end: '10:00', startRaw: 2300, endRaw: 1000 },
  });
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http: cloud([]), local: localWriter(shifted), store, log: () => {} });
  await assert.rejects(() => client.verifyLocalControl(), /Nothing will be written locally/);
  await assert.rejects(() => client.localSaveBattery({ reserve: 10 }), /not enabled/);
});

test('local writes stay off until the account enables them', async () => {
  const { store } = localState();
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http: cloud([]), local: localWriter(KNOWN_BLOCK), store, log: () => {} });
  await assert.rejects(() => client.localSaveCharge({ start: '23:00', end: '06:00', enabled: true, targetSoc: 100 }), /not enabled/);
  await assert.rejects(() => client.localSaveBattery({ reserve: 10 }), /not enabled/);
});

test('enabled local charge writes slot 1, the enable flag and the target', async () => {
  const { store } = localState({ verified: true, enabled: true });
  const local = localWriter(KNOWN_BLOCK);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http: cloud([]), local, store, log: () => {} });

  const result = await client.localSaveCharge({ start: '23:30', end: '05:30', enabled: true, targetSoc: 100 });
  assert.equal(result.written, 4);
  assert.deepEqual(
    local.writes.map((write) => [write.register, write.value]),
    [[94, 2330], [95, 530], [96, 1], [116, 100]]
  );
});

test('enabled local battery options write reserve and cutoff', async () => {
  const { store } = localState({ verified: true, enabled: true });
  const local = localWriter(KNOWN_BLOCK);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http: cloud([]), local, store, log: () => {} });

  await client.localSaveBattery({ reserve: 10, cutoff: 20 });
  assert.deepEqual(
    local.writes.map((write) => [write.register, write.value]),
    [[110, 10], [114, 20]]
  );

  local.writes.length = 0;
  await assert.rejects(() => client.localSaveBattery({ reserve: 20, cutoff: 10 }), /reserve \(20%\) is above cutoff \(10%\)/);
  assert.equal(local.writes.length, 0);
});

test('publishing manages the settings on the portal itself', async () => {
  const http = cloud([
    { match: '/presets/timed-charge', json: { data: { name: 'Timed Charge' } } },
    { match: '/settings/71/write', json: { data: { success: true } } },
    { match: '/settings/75/write', json: { data: { success: true } } },
    { match: '/communication-device', json: account().devices },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });

  const result = await client.publishSettings({
    start: '23:00',
    end: '06:00',
    enabled: true,
    targetSoc: 100,
    reserve: 10,
    cutoff: 20,
  });
  assert.deepEqual(result.written, ['Timed charge slot 1', 'reserve', 'cutoff']);

  const posts = http.requests.filter((entry) => entry.method === 'POST');
  assert.deepEqual(
    posts.map((entry) => entry.url.replace(/^.*\/inverter\/SA1234/, '')),
    ['/presets/timed-charge', '/settings/71/write', '/settings/75/write']
  );
  assert.deepEqual(JSON.parse(posts[0].body).slots, [
    { start_time: '23:00', end_time: '06:00', percent_limit: 100 },
  ]);
  assert.equal(JSON.parse(posts[1].body).value, 10);
  assert.equal(JSON.parse(posts[2].body).value, 20);
});

test('publishing checks every value before the first portal write', async () => {
  const http = cloud([]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });

  await assert.rejects(
    () => client.publishSettings({ start: '23:00', end: '06:00', enabled: true, targetSoc: 100, reserve: 20, cutoff: 10 }),
    /reserve \(20%\) is above cutoff \(10%\)/
  );
  await assert.rejects(
    () => client.publishSettings({ start: '25:00', end: '06:00', enabled: true, targetSoc: 100, reserve: 10, cutoff: 20 }),
    /HH:MM/
  );
  await assert.rejects(
    () => client.publishSettings({ start: '23:00', end: '06:00', enabled: true, targetSoc: 150, reserve: 10, cutoff: 20 }),
    /between 4 and 100/
  );
  assert.equal(http.calls.length, 0);
});

test('a refused portal write is reported, not counted as published', async () => {
  const http = cloud([
    { match: '/presets/timed-charge', json: { data: { name: 'Timed Charge' } } },
    { match: '/settings/71/write', json: { data: { success: false, message: 'The inverter is offline' } } },
    { match: '/communication-device', json: account().devices },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http, log: () => {}, local: noLocal });

  await assert.rejects(
    () => client.publishSettings({ start: '23:00', end: '06:00', enabled: true, targetSoc: 100, reserve: 10, cutoff: 20 }),
    /Battery reserve \(%\) was not written: The inverter is offline/
  );
});

test('publishing spends one account lookup and three writes', async () => {
  const http = cloud([
    { match: '/presets/timed-charge', json: { data: { name: 'Timed Charge' } } },
    { match: '/settings/71/write', json: { data: { success: true } } },
    { match: '/settings/75/write', json: { data: { success: true } } },
    { match: '/communication-device', json: account().devices },
  ]);
  const client = createGivEnergyClient({
    secrets: secretStore('key-for-the-exact-publish-count'),
    http,
    log: () => {},
    local: noLocal,
  });

  assert.equal(client.publishCost().calls, 4);
  const result = await client.publishSettings({
    start: '23:00',
    end: '06:00',
    enabled: true,
    targetSoc: 100,
    reserve: 10,
    cutoff: 20,
  });
  assert.equal(result.calls, 4);
  assert.equal(http.calls.length, 4);
  assert.equal(http.calls.filter((url) => url.includes('/communication-device')).length, 1);
  assert.equal(http.requests.filter((entry) => entry.method === 'POST').length, 3);
  // The account is cached now, so the next publish costs the three writes only.
  assert.equal(client.publishCost().calls, 3);
});

test('verification compares slot 1 with the portal, not a fixed charge', async () => {
  const portalSlot = { start_time: '23:00', end_time: '05:50', percent_limit: 100 };
  const http = cloud([
    { match: '/presets/timed-charge', json: { data: { name: 'Timed Charge', value: { enabled: true, slots: [portalSlot] } } } },
    { match: '/communication-device', json: account().devices },
  ]);
  const shifted = Object.assign({}, KNOWN_BLOCK, {
    chargeSlot1: { start: '23:00', end: '05:50', startRaw: 2300, endRaw: 550 },
  });
  const { store } = localState();
  const client = createGivEnergyClient({
    secrets: secretStore('key-with-full-permissions'),
    http,
    local: localWriter(shifted),
    store,
    log: () => {},
  });

  const verified = await client.verifyLocalControl();
  assert.equal(verified.record.verified, true);
  assert.equal(verified.record.matchedBy, 'portal');
  assert.deepEqual(verified.record.slot1, { start: '23:00', end: '05:50' });
});

test('a portal mismatch refuses verification even when it is no longer 06:00', async () => {
  const portalSlot = { start_time: '23:00', end_time: '05:00', percent_limit: 100 };
  const http = cloud([
    { match: '/presets/timed-charge', json: { data: { name: 'Timed Charge', value: { enabled: true, slots: [portalSlot] } } } },
    { match: '/communication-device', json: account().devices },
  ]);
  const shifted = Object.assign({}, KNOWN_BLOCK, {
    chargeSlot1: { start: '23:00', end: '05:50', startRaw: 2300, endRaw: 550 },
  });
  const { store } = localState();
  const client = createGivEnergyClient({
    secrets: secretStore('key-with-full-permissions'),
    http,
    local: localWriter(shifted),
    store,
    log: () => {},
  });

  await assert.rejects(() => client.verifyLocalControl(), /the portal reads 23:00 → 05:00/);
  await assert.rejects(() => client.localSaveBattery({ reserve: 10 }), /not enabled/);
});

test('the portal check can be done by hand, spending no call', async () => {
  const http = cloud([]);
  const { store } = localState();
  const client = createGivEnergyClient({
    secrets: secretStore('key-with-full-permissions'),
    http,
    local: localWriter(KNOWN_BLOCK),
    store,
    log: () => {},
  });

  const confirmed = await client.confirmLocalControl();
  assert.equal(confirmed.record.verified, true);
  assert.equal(confirmed.record.matchedBy, 'you');
  assert.equal(http.calls.length, 0);

  // Hand verification is enough to enable the local writes, still for free.
  await client.enableLocalControl(true);
  const result = await client.localSaveBattery({ reserve: 10, cutoff: 20 });
  assert.equal(result.written.length, 2);
  assert.equal(http.calls.length, 0);
});

test('a spent allowance refuses a publish before it spends a call', async () => {
  const http = cloud([
    {
      match: '/presets/timed-charge',
      status: 429,
      headers: { 'retry-after': '3600' },
      body: JSON.stringify({ message: 'You have used today’s fair usage allowance of 48 calls.' }),
    },
    { match: '/communication-device', json: account().devices },
  ]);
  const { state, store } = localState();
  const client = createGivEnergyClient({
    secrets: secretStore('key-with-full-permissions'),
    http,
    log: () => {},
    local: noLocal,
    store,
  });

  await assert.rejects(
    () =>
      client.savePreset('timed-charge', {
        enabled: true,
        slots: [{ start_time: '23:00', end_time: '05:50', percent_limit: 100 }],
      }),
    /rate-limited this key/
  );
  const cost = client.publishCost();
  assert.equal(cost.blocked, true);
  assert.equal(cost.resetsAt.length > 0, true);

  const before = http.calls.length;
  await assert.rejects(
    () => client.publishSettings({ start: '23:00', end: '05:50', enabled: true, targetSoc: 100, reserve: 10, cutoff: 20 }),
    /nothing was sent/
  );
  assert.equal(http.calls.length, before);

  // The window shows it without an attempt, and it survives a restart.
  assert.equal(state.ui.givenergyAllowance.blocked, true);
  assert.equal(state.ui.givenergyAllowance.until > Date.now(), true);

  // The cloud sections refuse the same way: no attempt, no call.
  await assert.rejects(() => client.controlState('schedules'), /was not attempted/);
  await assert.rejects(() => client.saveBatteryOptions({ reserve: 10 }), /was not attempted|not enabled|Unknown battery/);
  assert.equal(http.calls.length, before);
});

test('a spent allowance shortens the refusal and points at the hand check', async () => {
  const http = cloud([
    {
      match: '/presets/timed-charge',
      status: 429,
      headers: { 'retry-after': '3600' },
      body: JSON.stringify({ message: 'You have used today’s fair usage allowance of 48 calls.' }),
    },
    { match: '/communication-device', json: account().devices },
  ]);
  const shifted = Object.assign({}, KNOWN_BLOCK, {
    chargeSlot1: { start: '23:00', end: '05:59', startRaw: 2300, endRaw: 559 },
  });
  const { store } = localState();
  const client = createGivEnergyClient({
    secrets: secretStore('key-with-full-permissions'),
    http,
    local: localWriter(shifted),
    store,
    log: () => {},
  });

  await assert.rejects(
    () => client.savePreset('timed-charge', { enabled: true, slots: [{ start_time: '23:00', end_time: '05:59', percent_limit: 100 }] }),
    /rate-limited this key/
  );
  // The refusal names the reset, not the whole 429 body, and says what to do.
  await assert.rejects(() => client.verifyLocalControl(), /the API’s allowance is spent until/);
  await assert.rejects(() => client.verifyLocalControl(), /I checked it in the portal/);

  // The hand check still gets the LAN writes going, with no call.
  await client.confirmLocalControl();
  await client.enableLocalControl(true);
  const before = http.calls.length;
  const saved = await client.localSaveCharge({ start: '23:00', end: '05:59', enabled: true, targetSoc: 100 });
  assert.equal(saved.written, 4);
  assert.equal(http.calls.length, before);
});
