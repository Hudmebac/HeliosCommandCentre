'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createSkyTracker, parseArp, subnetPrefix, scanSubnet } = require('../src/main/skytracker');

const ARP = [
  'Interface: 192.168.0.188 --- 0xf',
  '  192.168.0.36          d4-52-ee-7f-10-87     dynamic',
  '  192.168.0.187         d4-52-ee-d9-15-10     dynamic',
  '  192.168.0.79          84-a9-3e-e7-41-34     dynamic',
].join('\n');

function memoryStore() {
  const state = { ui: { skyKnown: [] } };
  return {
    get: () => state,
    update: (mutator) => {
      mutator(state);
      return { state };
    },
  };
}

function tracker(options) {
  const opts = options || {};
  const store = opts.store || memoryStore();
  const instance = createSkyTracker(
    Object.assign(
      {
        store,
        subnet: () => '192.168.0.',
        scan: async () => ['192.168.0.36'],
        /* One line only, so a test that is about a sweep is not changed by the
           ARP pass finding the other unit too. */
        arp: async () => '  192.168.0.36          d4-52-ee-7f-10-87     dynamic',
        probe: async () => ({ open: true }),
        nameFor: async (host) => (host === '192.168.0.36' ? 'SKY.Home' : ''),
      },
      opts.instance || {}
    )
  );
  return { instance, store };
}

test('sky tracker: the subnet and the ARP table are read the way Windows prints them', () => {
  assert.equal(subnetPrefix('192.168.0.0/24'), '192.168.0.');
  assert.equal(subnetPrefix('10.0.0.5'), '10.0.0.');
  assert.equal(subnetPrefix(''), '');
  const table = parseArp(ARP);
  assert.equal(table.get('192.168.0.36'), 'd4-52-ee-7f-10-87');
  assert.equal(table.get('192.168.0.79'), '84-a9-3e-e7-41-34');
});

test('sky tracker: a scan remembers the unit with its address, MAC and name', async () => {
  const { instance } = tracker();
  const inventory = await instance.scanNow();
  assert.equal(inventory.total, 1);
  assert.equal(inventory.online, 1);
  const unit = inventory.units[0];
  assert.equal(unit.ip, '192.168.0.36');
  assert.equal(unit.mac, 'd4-52-ee-7f-10-87');
  assert.equal(unit.name, 'SKY.Home');
  assert.equal(unit.online, true);
  assert.ok(unit.firstSeen);
  assert.ok(inventory.lastScanAt);
});

test('sky tracker: a unit that is off stays in the list and comes back as offline', async () => {
  const shared = memoryStore();
  const scanning = tracker({
    store: shared,
    instance: { scan: async () => ['192.168.0.36', '192.168.0.187'] },
  }).instance;
  const first = await scanning.scanNow();
  assert.equal(first.total, 2);
  scanning.stop();

  /* The same store: a sweep that misses a unit must not remove it. */
  const quiet = tracker({ store: shared, instance: { scan: async () => ['192.168.0.36'] } }).instance;
  const after = await quiet.scanNow();
  assert.equal(after.total, 2, 'the unit that is asleep is still listed');
  assert.equal(after.online, 1);
  const asleep = after.units.find((unit) => unit.ip === '192.168.0.187');
  assert.equal(asleep.online, false);
  assert.ok(asleep.lastSeen, 'the last time it was seen is kept');
  quiet.stop();
});

test('sky tracker: a poll marks a unit online when it answers and offline when it stops', async () => {
  const shared = memoryStore();
  const instance = tracker({ store: shared }).instance;
  await instance.scanNow();

  const online = await instance.poll();
  assert.equal(online.total, 1, 'only the one known unit is listed');
  assert.equal(online.online, 1);

  const silent = tracker({
    store: shared,
    instance: { probe: async () => ({ open: false }), arp: async () => '' },
  }).instance;
  const offline = await silent.poll();
  assert.equal(offline.online, 0);
  assert.equal(offline.total, 1, 'the unit is still listed');
  assert.equal(offline.units[0].online, false);
});

test('sky tracker: a unit that wakes shows up in ARP and is identified without a sweep', async () => {
  const instance = tracker({ instance: { scan: async () => [] } }).instance;
  const empty = await instance.scanNow();
  assert.equal(empty.total, 0);

  const woke = await instance.poll();
  assert.equal(woke.total, 1, 'the Sky MAC in the ARP table is found');
  assert.equal(woke.units[0].ip, '192.168.0.36');
  assert.equal(woke.units[0].online, true);
});

test('sky tracker: a new address for the same unit updates one row, and a non-Sky host is ignored', async () => {
  const shared = memoryStore();
  const instance = tracker({ store: shared }).instance;
  await instance.scanNow();

  const moved = tracker({
    store: shared,
    instance: {
      scan: async () => ['192.168.0.99'],
      arp: async () => '  192.168.0.99          d4-52-ee-7f-10-87     dynamic',
    },
  }).instance;
  const inventory = await moved.scanNow();
  assert.equal(inventory.total, 1, 'the same MAC is one unit, not two');
  assert.equal(inventory.units[0].ip, '192.168.0.99');

  const strangers = tracker({
    instance: {
      scan: async () => [],
      arp: async () => '  192.168.0.140         74-ec-b2-ee-3d-7b     dynamic',
    },
  }).instance;
  const none = await strangers.poll();
  assert.equal(none.total, 0, 'a non-Sky MAC is not a Sky unit');
});

test('sky tracker: the sweep only keeps the hosts that answer on RICS', async () => {
  const found = await scanSubnet('192.168.0.', {
    probe: async (host) => ({ open: host === '192.168.0.36' || host === '192.168.0.187' }),
    concurrency: 32,
  });
  assert.deepEqual(found, ['192.168.0.187', '192.168.0.36']);
});
