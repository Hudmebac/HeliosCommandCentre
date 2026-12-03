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
  return {
    calls,
    async getJson(url, options) {
      calls.push(url);
      const route = routes.find((entry) => url.includes(entry.match));
      if (!route) return { ok: false, status: 404, error: `HTTP 404 from ${url}`, json: null };
      if (typeof route.status === 'number' && route.status !== 200) {
        return { ok: false, status: route.status, error: `HTTP ${route.status} from ${url}`, json: null };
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
