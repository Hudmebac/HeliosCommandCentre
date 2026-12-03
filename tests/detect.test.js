'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { detect } = require('../src/main/detect');

function fakeRegistry(plugins) {
  return {
    ids: () => Object.keys(plugins),
    get: (id) => plugins[id] || null,
  };
}

const ctx = { http: { request: async () => ({ ok: false, status: 0, headers: {}, body: '' }) } };

test('detection picks the plugin whose probe succeeds and matches the type', async () => {
  const registry = fakeRegistry({
    lgtvnetcast: {
      name: 'LG NetCast (UDAP)',
      deviceTypes: ['tv_lg'],
      capabilities: [{ id: 'power' }],
      probe: async () => ({ ok: true, info: { model: '29LN470U-ZB_89', tvEvent: 'NC4.0 SU1' } }),
    },
    router: {
      name: 'Router',
      deviceTypes: ['router'],
      capabilities: [{ id: 'status' }],
      probe: async () => ({ ok: false, error: 'not a router' }),
    },
  });
  const result = await detect({ id: 'd1', type: 'tv_lg', host: '192.168.0.137' }, registry, ctx);
  assert.equal(result.best.pluginId, 'lgtvnetcast');
  assert.ok(result.best.score >= 60);
  assert.equal(result.candidates.length, 1);
});

test('generic transports never win detection', async () => {
  const registry = fakeRegistry({
    webapp: { name: 'Web app', deviceTypes: ['web'], capabilities: [], probe: async () => ({ ok: true, info: { title: 'TV UI' } }) },
  });
  const result = await detect({ id: 'd2', host: '192.168.0.137' }, registry, ctx);
  assert.equal(result.best, null);
});

test('identity outranks a bare HTTP answer, and the match is stored-ready', async () => {
  const registry = fakeRegistry({
    lgtvnetcast: {
      name: 'LG NetCast (UDAP)',
      deviceTypes: ['tv_lg'],
      capabilities: [{ id: 'power' }],
      pairing: true,
      probe: async () => ({ ok: true, info: { model: '29LN470U-ZB_89', friendlyName: '[TV][LG]29LN470U-ZB' } }),
    },
    sky: {
      name: 'Sky box',
      deviceTypes: ['tv_stb'],
      capabilities: [{ id: 'power' }],
      probe: async () => ({ ok: true, info: {} }),
    },
  });
  const result = await detect({ id: 'd3', type: 'tv_lg' }, registry, ctx);
  assert.equal(result.best.pluginId, 'lgtvnetcast');
  assert.equal(result.best.pairing, true);
  assert.ok(result.best.info.model);
  assert.ok(result.candidates.some((entry) => entry.pluginId === 'sky'));
});

test('a bare HTTP answer is not an identification', async () => {
  const registry = fakeRegistry({
    camera: {
      name: 'Camera / ONVIF',
      deviceTypes: ['camera'],
      capabilities: [{ id: 'snapshot' }],
      probe: async () => ({ ok: true, info: {} }),
    },
  });
  const result = await detect({ id: 'd5', type: 'generic', host: '192.168.0.103' }, registry, ctx);
  assert.equal(result.best, null);
  assert.equal(result.confident, false);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].confident, false);
});

test('an exact device-type match qualifies without an identity banner', async () => {
  const registry = fakeRegistry({
    sky: {
      name: 'Sky box',
      deviceTypes: ['tv_stb'],
      capabilities: [{ id: 'power' }],
      probe: async () => ({ ok: true, info: {} }),
    },
  });
  const result = await detect({ id: 'd6', type: 'tv_stb' }, registry, ctx);
  assert.equal(result.best.pluginId, 'sky');
  assert.equal(result.best.typeMatch, true);
});

test('a probing plugin that hangs is ignored, not fatal', async () => {
  const registry = fakeRegistry({
    slow: { name: 'Slow', deviceTypes: [], capabilities: [], probe: () => new Promise(() => {}) },
    lgtvnetcast: { name: 'LG NetCast (UDAP)', deviceTypes: ['tv_lg'], capabilities: [{ id: 'power' }], probe: async () => ({ ok: true, info: { model: 'X' } }) },
  });
  const started = Date.now();
  const result = await detect({ id: 'd4', type: 'tv_lg' }, registry, ctx);
  assert.equal(result.best.pluginId, 'lgtvnetcast');
  assert.ok(Date.now() - started < 7000, 'a hung probe is capped');
});
