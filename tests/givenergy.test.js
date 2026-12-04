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

test('the free read and your own check are the whole verification', async () => {
  const http = cloud([]);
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

  // Enabling before the check refuses, and spends nothing.
  await assert.rejects(() => client.enableLocalControl(true), /Nothing is confirmed yet/);
  assert.equal(http.calls.length, 0);

  const confirmed = await client.confirmLocalControl();
  assert.equal(confirmed.record.verified, true);
  assert.equal(confirmed.record.matchedBy, 'you');
  assert.deepEqual(confirmed.record.slot1, { start: '23:00', end: '05:59' });
  assert.equal(http.calls.length, 0);

  await client.enableLocalControl(true);
  const saved = await client.localSaveCharge({ start: '23:00', end: '05:59', enabled: true, targetSoc: 100 });
  assert.equal(saved.written, 4);
  assert.equal(http.calls.length, 0);
});

test('a slot that does not decode refuses the hand check', async () => {
  const http = cloud([]);
  const broken = Object.assign({}, KNOWN_BLOCK, {
    chargeSlot1: { start: null, end: null, startRaw: null, endRaw: null },
  });
  const { store } = localState();
  const client = createGivEnergyClient({
    secrets: secretStore('key-with-full-permissions'),
    http,
    local: localWriter(broken),
    store,
    log: () => {},
  });

  await assert.rejects(() => client.confirmLocalControl(), /did not decode to two times/);
  await assert.rejects(() => client.enableLocalControl(true), /Nothing is confirmed yet/);
  await assert.rejects(() => client.localSaveBattery({ reserve: 10 }), /not enabled/);
  assert.equal(http.calls.length, 0);
});

test('a spent allowance never blocks the hand check or the LAN write', async () => {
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
  const cloudCalls = http.calls.length;

  await client.confirmLocalControl();
  await client.enableLocalControl(true);
  const saved = await client.localSaveCharge({ start: '23:00', end: '05:59', enabled: true, targetSoc: 100 });
  assert.equal(saved.written, 4);
  assert.equal(http.calls.length, cloudCalls);
  assert.equal(client.publishCost().blocked, true);
});

test('tariff cost: each slot prices its own usage, and a flat export slot credits the export', async () => {
  const http = cloud([]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http });
  const cost = await client.tariffCost({
    standingPencePerDay: 48.5,
    from: '2026-12-01',
    to: '2026-12-02',
    import: [
      { from: '23:00', to: '06:00', pencePerKwh: 9, kwh: 10 },
      { from: '06:00', to: '23:00', pencePerKwh: 25.5, kwh: 18 },
    ],
    export: [{ pencePerKwh: 15, kwh: 4 }],
  });
  assert.equal(cost.days, 2);
  assert.equal(cost.importedKwh, 28);
  assert.equal(cost.exportedKwh, 4);
  assert.equal(cost.importPence, 549);
  assert.equal(cost.exportPence, 60);
  assert.equal(cost.standingPence, 97);
  assert.equal(cost.totalPence, 586);
  assert.equal(cost.totalPounds, 5.86);
  assert.equal(cost.effectivePencePerKwh, 23.07);
  assert.deepEqual(
    cost.importLines.map((line) => line.label),
    ['23:00 → 06:00', '06:00 → 23:00']
  );
  assert.deepEqual(
    cost.exportLines.map((line) => line.label),
    ['all day']
  );
  assert.equal(http.calls.length, 0);
});

test('tariff cost: a named slot labels its line and carries a share of the usage', async () => {
  const client = createGivEnergyClient({ secrets: secretStore('key'), http: cloud([]) });
  const cost = await client.tariffCost({
    standingPencePerDay: 0,
    from: '2026-12-01',
    to: '2026-12-01',
    import: [
      { name: '  Off-peak  ', from: '23:00', to: '06:00', pencePerKwh: 9, kwh: 30 },
      { name: 'Peak', from: '06:00', to: '23:00', pencePerKwh: 25, kwh: 10 },
    ],
    export: [{ name: 'SEG', pencePerKwh: 15, kwh: 4 }],
  });
  assert.deepEqual(cost.importLines.map((line) => line.name), ['Off-peak', 'Peak']);
  assert.deepEqual(cost.importLines.map((line) => line.label), ['Off-peak', 'Peak']);
  assert.deepEqual(cost.importLines.map((line) => line.share), [75, 25]);
  assert.deepEqual(cost.importLines.map((line) => line.window), ['23:00 → 06:00', '06:00 → 23:00']);
  assert.equal(cost.exportLines[0].name, 'SEG');
  assert.equal(cost.exportLines[0].share, 100);
  assert.equal(cost.standingPencePerDay, 0);
});

test('tariff cost: a slot name longer than 40 characters is refused', async () => {
  const client = createGivEnergyClient({ secrets: secretStore('key'), http: cloud([]) });
  await assert.rejects(
    () =>
      client.tariffCost({
        from: '2026-12-01',
        to: '2026-12-01',
        import: [{ name: 'x'.repeat(41), pencePerKwh: 25 }],
      }),
    /at most 40 characters/
  );
});

test('tariff cost: slots with no usage are just the standing charge', async () => {
  const client = createGivEnergyClient({ secrets: secretStore('key'), http: cloud([]) });
  const cost = await client.tariffCost({
    standingPencePerDay: 50,
    from: '2026-12-03',
    to: '2026-12-03',
    import: [{ pencePerKwh: 30 }],
    export: [{ pencePerKwh: 15 }],
  });
  assert.equal(cost.days, 1);
  assert.equal(cost.importedKwh, 0);
  assert.equal(cost.importPence, 0);
  assert.equal(cost.totalPence, 50);
  assert.equal(cost.effectivePencePerKwh, 0);
});

test('tariff cost: overlapping slots, mixed all-day slots and bad times are refused', async () => {
  const client = createGivEnergyClient({ secrets: secretStore('key'), http: cloud([]) });
  const base = { from: '2026-12-01', to: '2026-12-02', import: [{ pencePerKwh: 25 }] };
  await assert.rejects(
    () =>
      client.tariffCost(
        Object.assign({}, base, {
          import: [
            { from: '23:00', to: '06:00', pencePerKwh: 9 },
            { from: '05:00', to: '12:00', pencePerKwh: 25 },
          ],
        })
      ),
    /slots 1 and 2 overlap/
  );
  await assert.rejects(
    () => client.tariffCost(Object.assign({}, base, { import: [{ pencePerKwh: 9 }, { pencePerKwh: 25 }] })),
    /only one all-day slot/
  );
  await assert.rejects(
    () =>
      client.tariffCost(
        Object.assign({}, base, {
          import: [{ pencePerKwh: 9 }, { from: '06:00', to: '23:00', pencePerKwh: 25 }],
        })
      ),
    /cannot mix an all-day slot/
  );
  await assert.rejects(
    () => client.tariffCost(Object.assign({}, base, { import: [{ from: '25:00', to: '06:00', pencePerKwh: 9 }] })),
    /needs both times/
  );
  await assert.rejects(
    () => client.tariffCost(Object.assign({}, base, { import: [{ pencePerKwh: -1 }] })),
    /rate \(p\/kWh\)/
  );
  await assert.rejects(() => client.tariffCost({ import: [{ pencePerKwh: 25 }] }), /from and a to date/);
  await assert.rejects(
    () => client.tariffCost({ from: '2026-12-02', to: '2026-12-01', import: [{ pencePerKwh: 25 }] }),
    /ends before it starts/
  );
});

test('ev commands: each command carries the payload the API expects', async () => {
  const http = cloud([
    { match: '/commands/start-charge', json: { data: { code: 0, success: true, message: 'Accepted' } } },
    { match: '/commands/stop-charge', json: { data: { success: true } } },
    { match: '/commands/set-plug-and-go', json: { data: { success: true } } },
    { match: '/commands/adjust-charge-power-limit', json: { data: { success: true } } },
    { match: '/commands/set-session-energy-limit', json: { data: { success: true } } },
    { match: '/ev-charger', json: { data: [{ uuid: 'abc-uuid', status: 'ready' }] } },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http });
  await client.evCommand('start-charge');
  await client.evCommand('set-plug-and-go', { enabled: true });
  await client.evCommand('adjust-charge-power-limit', { limit: 16 });
  await client.evCommand('set-session-energy-limit', { limit: 12.5 });
  const bodies = http.requests
    .filter((entry) => entry.method === 'POST' && entry.url.includes('/commands/'))
    .map((entry) => JSON.parse(entry.body));
  assert.deepEqual(bodies, [{}, { enabled: true }, { limit: 16 }, { limit: 12.5 }]);
  await assert.rejects(() => client.evCommand('adjust-charge-power-limit', { limit: 40 }), /between 6 and 32/);
  await assert.rejects(
    () => client.evCommand('set-session-energy-limit', { limit: 'many' }),
    /between 0.1 and 250/
  );
});

test('half-hourly flows: each half hour lands in the slot that covers it', async () => {
  const http = cloud([
    { match: '/communication-device', json: account().devices },
    {
      match: '/energy-flows',
      json: {
        data: [
          { start_time: '2026-12-01 23:30', data: { 2: 0, 3: 1.5, 4: 0.5, 6: 0 } },
          { start_time: '2026-12-02 00:30', data: { 3: 2, 4: 0 } },
          { start_time: '2026-12-02 07:00', data: { 3: 3 } },
          { start_time: '2026-12-02 12:00', data: { 3: 4, 4: 0 } },
          { start_time: '2026-12-02 20:00', data: { 2: 1, 6: 0.5, 3: 1 } },
        ],
      },
    },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http });
  const usage = await client.flowUsage({
    from: '2026-12-01',
    to: '2026-12-02',
    import: [
      { from: '23:00', to: '06:00', pencePerKwh: 9 },
      { from: '06:00', to: '23:00', pencePerKwh: 25 },
    ],
    export: [{ pencePerKwh: 15 }],
  });
  assert.equal(usage.days, 2);
  assert.equal(usage.points, 5);
  assert.deepEqual(usage.importKwh, [4, 8]);
  assert.deepEqual(usage.exportKwh, [1.5]);
  assert.equal(usage.importedKwh, 12);
  assert.equal(usage.exportedKwh, 1.5);
  assert.equal(usage.uncoveredKwh, 0);
  const request = http.requests.find((entry) => entry.url.includes('/energy-flows'));
  assert.equal(request.method, 'POST');
  assert.deepEqual(JSON.parse(request.body), {
    start_time: '2026-12-01 00:00',
    end_time: '2026-12-02 23:59',
    grouping: 0,
    types: [2, 3, 4, 6],
  });

  const uncovered = await client.flowUsage({
    from: '2026-12-01',
    to: '2026-12-02',
    import: [{ from: '06:00', to: '23:00', pencePerKwh: 25 }],
  });
  assert.deepEqual(uncovered.importKwh, [8]);
  assert.equal(uncovered.uncoveredKwh, 4);
});

test('half-hourly flows: a long period, a missing slot and empty flows are refused', async () => {
  const client = createGivEnergyClient({ secrets: secretStore('key'), http: cloud([]) });
  const importSlots = [{ pencePerKwh: 25 }];
  await assert.rejects(
    () =>
      client.flowUsage({
        from: '2026-01-01',
        to: '2026-06-01',
        import: importSlots,
      }),
    /at most 31 days/
  );
  await assert.rejects(
    () => client.flowUsage({ from: '2026-12-01', to: '2026-12-02', import: [] }),
    /Give the import tariff a slot/
  );
  const empty = createGivEnergyClient({
    secrets: secretStore('key'),
    http: cloud([
      { match: '/communication-device', json: account().devices },
      { match: '/energy-flows', json: { data: [] } },
    ]),
  });
  await assert.rejects(
    () => empty.flowUsage({ from: '2026-12-01', to: '2026-12-02', import: importSlots }),
    /no half-hourly flows/
  );
  const quiet = createGivEnergyClient({
    secrets: secretStore('key'),
    http: cloud([
      { match: '/communication-device', json: account().devices },
      { match: '/energy-flows', json: { data: [{ start_time: '2026-12-02 12:00', data: { 2: 0 } }] } },
    ]),
  });
  await assert.rejects(
    () => quiet.flowUsage({ from: '2026-12-02', to: '2026-12-02', import: importSlots }),
    /came back empty/
  );
});

test('half-hourly flows: a 429 is reported and the entered usage is untouched', async () => {
  const http = cloud([
    { match: '/communication-device', json: account().devices },
    {
      match: '/energy-flows',
      status: 429,
      headers: { 'retry-after': '3600' },
      body: JSON.stringify({ message: 'You have used today’s fair usage allowance of 48 calls.' }),
    },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore('key-with-full-permissions'), http });
  const slots = [{ pencePerKwh: 25 }];
  await assert.rejects(
    () => client.flowUsage({ from: '2026-12-01', to: '2026-12-02', import: slots }),
    /rate-limited this key/
  );
  assert.equal(client.publishCost().blocked, true);
});

test('supplier tariffs: the supplier list is read from its open API, no key', async () => {
  const http = cloud([
    {
      match: '/products/?page_size=250',
      json: {
        count: 2,
        results: [
          {
            code: 'AGILE-24-10-01',
            direction: 'IMPORT',
            display_name: 'Agile Octopus',
            is_variable: true,
          },
          {
            code: 'OUTGOING-VAR-24-06-17',
            direction: 'EXPORT',
            display_name: 'Outgoing Octopus',
            is_variable: true,
          },
        ],
      },
    },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore(null), http });
  const found = await client.supplierTariffs({ supplier: 'octopus', region: 'H' });
  assert.equal(found.supplier.name, 'Octopus Energy');
  assert.equal(found.region, 'H');
  assert.deepEqual(found.tariffs.map((product) => product.code), [
    'AGILE-24-10-01',
    'OUTGOING-VAR-24-06-17',
  ]);
  assert.deepEqual(found.tariffs.map((product) => product.direction), ['import', 'export']);
  assert.equal(http.calls.length, 1);
  assert.ok(http.calls[0].startsWith('https://api.octopus.energy/v1/products/'));
});

test('supplier rates: the newest published day becomes the slots, and a single rate one all-day slot', async () => {
  const at = new Date();
  const day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  const clock = (date) => date.toISOString().slice(11, 16);
  const hours = (offset) => new Date(day.getTime() + offset * 60 * 60 * 1000);
  const windowFrom = hours(6);
  const windowTo = hours(10);
  const clockFrom = clock(windowFrom);
  const clockTo = clock(windowTo);
  const http = cloud([
    {
      match: '/standard-unit-rates/',
      json: {
        results: [
          /* Yesterday's prices and an older window are history, not today. */
          { valid_from: hours(-18), valid_to: hours(-14), value_inc_vat: 8.95 },
          { valid_from: hours(-30 * 24), valid_to: hours(-20 * 24), value_inc_vat: 40 },
          { valid_from: windowFrom.toISOString(), valid_to: windowTo.toISOString(), value_inc_vat: 8.95 },
          {
            valid_from: windowTo.toISOString(),
            valid_to: hours(30).toISOString(),
            value_inc_vat: 9.5,
          },
        ],
      },
    },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore(null), http });
  const found = await client.supplierRates({ supplier: 'octopus', region: 'H', code: 'go-var-24-06-17' });
  assert.equal(found.code, 'GO-VAR-24-06-17');
  assert.deepEqual(found.slots, [
    { from: clockFrom, to: clockTo, pencePerKwh: 8.95 },
    { from: clockTo, to: clockFrom, pencePerKwh: 9.5 },
  ]);
  assert.ok(
    http.calls[0].includes(
      '/products/GO-VAR-24-06-17/electricity-tariffs/E-1R-GO-VAR-24-06-17-H/standard-unit-rates/'
    )
  );
});

test('supplier rates: a single published window fills one all-day slot', async () => {
  const at = new Date();
  const day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  const http = cloud([
    {
      match: '/standard-unit-rates/',
      json: {
        results: [{ valid_from: day.toISOString(), valid_to: null, value_inc_vat: 26.4664 }],
      },
    },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore(null), http });
  const found = await client.supplierRates({ supplier: 'octopus', region: 'H', code: 'VAR-22-11-01' });
  assert.deepEqual(found.slots, [{ from: '', to: '', pencePerKwh: 26.47 }]);
});

test('supplier: an unknown supplier, a bad region or no tariff is refused before any call', async () => {
  const http = cloud([]);
  const client = createGivEnergyClient({ secrets: secretStore(null), http });
  await assert.rejects(() => client.supplierTariffs({ supplier: 'npower' }), /no open tariff Helios can read/);
  await assert.rejects(
    () => client.supplierRates({ supplier: 'octopus', region: 'Z', code: 'X' }),
    /one letter, A to P/
  );
  await assert.rejects(() => client.supplierRates({ supplier: 'octopus', code: '' }), /Pick one of the supplier/);
  assert.equal(http.calls.length, 0);
});

test('supplier rates: more windows than Helios prices cover are refused', async () => {
  const at = new Date();
  const day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  const span = (1440 / 9) * 60 * 1000;
  const rows = Array.from({ length: 9 }, (unused, index) => ({
    valid_from: new Date(day.getTime() + index * span).toISOString(),
    valid_to: new Date(day.getTime() + (index + 1) * span).toISOString(),
    value_inc_vat: 20 + index,
  }));
  const http = cloud([{ match: '/standard-unit-rates/', json: { results: rows } }]);
  const client = createGivEnergyClient({ secrets: secretStore(null), http });
  await assert.rejects(
    () => client.supplierRates({ supplier: 'octopus', region: 'H', code: 'AGILE-24-10-01' }),
    /9 windows a day/
  );
});

test('supplier rates: a partial published day is refused rather than priced', async () => {
  const at = new Date();
  const day = new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), at.getUTCDate()));
  const half = new Date(day.getTime() + 30 * 60 * 1000);
  const http = cloud([
    {
      match: '/standard-unit-rates/',
      json: {
        results: [
          { valid_from: day.toISOString(), valid_to: half.toISOString(), value_inc_vat: 20 },
          { valid_from: half.toISOString(), valid_to: new Date(day.getTime() + 60 * 60 * 1000).toISOString(), value_inc_vat: 21 },
        ],
      },
    },
  ]);
  const client = createGivEnergyClient({ secrets: secretStore(null), http });
  await assert.rejects(
    () => client.supplierRates({ supplier: 'octopus', region: 'H', code: 'AGILE-24-10-01' }),
    /not the whole day/
  );
});

test('suppliers: the list names each supplier and whether it has an open feed', async () => {
  const http = cloud([]);
  const client = createGivEnergyClient({ secrets: secretStore(null), http });
  const found = client.suppliers();
  assert.deepEqual(found.suppliers.map((entry) => entry.id), ['octopus', 'edf']);
  assert.equal(found.suppliers[0].open, true);
  assert.equal(found.suppliers[1].open, true);
  assert.equal(found.suppliers[1].name, 'EDF Energy');
  assert.equal(http.calls.length, 0);
});

test('suppliers: EDF names its tariffs and reads the published regional table', async () => {
  const html = `<table>
    <thead><tr>
      <th>Region</th><th>Peak rate</th><th>Off-peak rate</th><th>Standing charge</th>
    </tr></thead>
    <tbody>
      <tr><th>North West England</th><td>36.70p/kWh</td><td>6.66p/kWh</td><td>50.83p/day</td></tr>
      <tr><th>Southern England</th><td>36.37p/kWh</td><td>6.66p/kWh</td><td>52.97p/day</td></tr>
    </tbody>
  </table>`;
  const http = cloud([]);
  http.request = async (url) => {
    http.calls.push(url);
    return { ok: true, status: 200, body: html, json: null };
  };
  const client = createGivEnergyClient({ secrets: secretStore(null), http });
  const list = await client.supplierTariffs({ supplier: 'edf', region: 'H' });
  assert.deepEqual(list.tariffs.map((tariff) => tariff.code), [
    'EDF-STANDARD-VARIABLE',
    'EDF-GOELECTRIC',
    'EDF-SIMPLY-FIXED',
    'EDF-SIMPLY-TRACKER',
  ]);
  assert.equal(http.calls.length, 0);
  const rates = await client.supplierRates({ supplier: 'edf', region: 'H', code: 'EDF-GOELECTRIC' });
  assert.deepEqual(rates.slots, [
    { from: '23:00', to: '06:00', pencePerKwh: 6.66 },
    { from: '06:00', to: '23:00', pencePerKwh: 36.37 },
  ]);
  assert.equal(rates.standingPencePerDay, 52.97);
  assert.ok(http.calls[0].endsWith('/tariffs/goelectric'));
});

test('suppliers: EDF single-rate tariffs fill one all-day slot, and a page without the region is refused', async () => {
  const single = `<table><thead><tr><th>Region</th><th>Unit rate</th><th>Standing charge</th></tr></thead>
    <tbody><tr><th>London</th><td>25.60p/kWh</td><td>57.23p/day</td></tr></tbody></table>`;
  const http = cloud([]);
  http.request = async (url) => ({ ok: true, status: 200, body: single, json: null, url });
  const client = createGivEnergyClient({ secrets: secretStore(null), http });
  const rates = await client.supplierRates({
    supplier: 'edf',
    region: 'C',
    code: 'EDF-STANDARD-VARIABLE',
  });
  assert.deepEqual(rates.slots, [{ from: '', to: '', pencePerKwh: 25.6 }]);
  assert.equal(rates.standingPencePerDay, 57.23);
  await assert.rejects(
    () => client.supplierRates({ supplier: 'edf', region: 'H', code: 'EDF-STANDARD-VARIABLE' }),
    /no row for region H/
  );
  await assert.rejects(
    () => client.supplierRates({ supplier: 'edf', region: 'H', code: 'EDF-UNKNOWN' }),
    /Pick one of EDF/
  );
});
