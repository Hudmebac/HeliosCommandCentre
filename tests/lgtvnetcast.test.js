'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const plugin = require('../src/main/plugins/lgtvnetcast');

function fakeHttp(handler) {
  const calls = [];
  return {
    calls,
    request: async (url, options) => {
      calls.push({ url, options });
      return handler(url, options);
    },
  };
}

const xml = (inner) => ({ ok: true, status: 200, headers: {}, body: '<?xml version="1.0"?><envelope>' + inner + '</envelope>' });

test('pair start posts AuthKeyReq to the UDAP pairing endpoint', async () => {
  const ctx = { http: fakeHttp(() => xml('<ROAPError>200</ROAPError>')) };
  const result = await plugin.pair({ host: '192.168.0.137', port: 8080 }, ctx, {});
  assert.equal(result.ok, true);
  assert.equal(result.awaitingCode, true);
  assert.equal(ctx.http.calls.length, 1);
  assert.match(ctx.http.calls[0].url, /\/udap\/api\/pairing$/);
  assert.equal(ctx.http.calls[0].options.method, 'POST');
  assert.match(ctx.http.calls[0].options.body, /AuthKeyReq/);
});

test('pairing sends no User-Agent, which this firmware rejects with HTTP 400', async () => {
  const ctx = { http: fakeHttp(() => xml('<ROAPError>200</ROAPError>')) };
  await plugin.pair({ host: '192.168.0.137' }, ctx, {});
  const headers = ctx.http.calls[0].options.headers;
  assert.equal(headers['Content-Type'], 'application/atom+xml');
  assert.equal(headers['User-Agent'], undefined);
});

test('data queries do send UDAP/2.0, which rootservice.xml requires', async () => {
  const ctx = { http: fakeHttp(() => xml('<device><modelName>29LN470U-ZB_89</modelName></device>')) };
  await plugin.probe({ host: '192.168.0.137' }, ctx);
  assert.equal(ctx.http.calls[0].options.headers['User-Agent'], 'UDAP/2.0');
  assert.match(ctx.http.calls[0].url, /target=rootservice\.xml/);
});

test('pair complete trades the code for a session and stores it', async () => {
  const saved = [];
  const ctx = {
    http: fakeHttp(() => xml('<session>sess-42</session>')),
    saveDeviceSecret: (device, label, value) => saved.push({ label, value }),
  };
  const result = await plugin.pair({ host: '192.168.0.137' }, ctx, { code: '123456' });
  assert.equal(result.ok, true);
  assert.equal(result.paired, true);
  assert.match(ctx.http.calls[0].options.body, /AuthReq/);
  assert.match(ctx.http.calls[0].options.body, /123456/);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].value, '123456');
});

test('a refused code reports the television detail and refreshes the key', async () => {
  let pairingCalls = 0;
  const ctx = {
    http: fakeHttp((url, options) => {
      pairingCalls += 1;
      if (options.body.includes('AuthKeyReq')) return xml('<ROAPError>200</ROAPError>');
      return {
        ok: false,
        status: 400,
        headers: {},
        body: '<envelope><ROAPError>400</ROAPError><ROAPErrorDetail>Invalid pairing key</ROAPErrorDetail></envelope>',
      };
    }),
  };
  const result = await plugin.pair({ host: '192.168.0.137' }, ctx, { code: '123456' });
  assert.equal(result.ok, false);
  assert.match(result.error, /Invalid pairing key/);
  assert.equal(result.refreshed, true);
  assert.ok(pairingCalls >= 2);
});

test('a dropped connection is reported as a wrong or expired code', async () => {
  let seenAuthReq = false;
  const ctx = {
    http: fakeHttp((url, options) => {
      if (options.body.includes('AuthKeyReq')) return xml('<ROAPError>200</ROAPError>');
      seenAuthReq = true;
      return { ok: false, status: 0, error: 'write ECONNABORTED', headers: {}, body: '' };
    }),
  };
  const result = await plugin.pair({ host: '192.168.0.137' }, ctx, { code: '123456' });
  assert.equal(seenAuthReq, true);
  assert.equal(result.ok, false);
  assert.match(result.error, /wrong or expired code/);
  assert.equal(result.refreshed, true);
});

test('pairing falls back to the ROAP transport when UDAP refuses the request', async () => {
  const ctx = {
    http: fakeHttp((url) =>
      url.includes('/roap/api/auth') ? xml('<session>roap-session</session>') : { ok: false, status: 400, headers: {}, body: '' }
    ),
    saveDeviceSecret: () => {},
  };
  const result = await plugin.pair({ host: '192.168.0.137' }, ctx, { code: '123456' });
  assert.equal(result.ok, true);
  assert.equal(result.paired, true);
  const paths = ctx.http.calls.map((call) => call.url);
  assert.ok(paths.some((url) => url.includes('/udap/api/pairing')));
  assert.ok(paths.some((url) => url.includes('/roap/api/auth')));
});

test('the pairing code is normalised to digits only', async () => {
  const saved = [];
  const ctx = { http: fakeHttp(() => xml('<session>s</session>')), saveDeviceSecret: (d, l, v) => saved.push(v) };
  await plugin.pair({ host: '192.168.0.137' }, ctx, { code: ' 12 34 56 ' });
  assert.equal(saved[0], '123456');
});

test('command pairs for a session then sends HandleKeyInput', async () => {
  plugin._resetSessions();
  const ctx = {
    http: fakeHttp((url) => (url.includes('/pairing') ? xml('<session>sess-7</session>') : xml('<ROAPError>200</ROAPError>'))),
    secrets: { get: () => '123456' },
  };
  const result = await plugin.command({ host: '192.168.0.137', credentialId: 'cred-1' }, ctx, 'volume-up');
  assert.equal(result.ok, true);
  const commandCall = ctx.http.calls.find((call) => call.url.includes('/udap/api/command'));
  assert.ok(commandCall, 'command endpoint was called');
  assert.match(commandCall.options.body, /HandleKeyInput/);
  assert.match(commandCall.options.body, /<value>24<\/value>/);
  assert.match(commandCall.options.body, /<session>sess-7<\/session>/);
});

test('command refuses to guess when the set is not paired', async () => {
  plugin._resetSessions();
  const ctx = { http: fakeHttp(() => xml('')), secrets: { get: () => '' } };
  const result = await plugin.command({ host: '192.168.0.137', credentialId: '' }, ctx, 'volume-up');
  assert.equal(result.ok, false);
  assert.equal(result.needsPairing, true);
  assert.equal(ctx.http.calls.length, 0);
});

test('a session from pairing is reused instead of re-pairing for every key', async () => {
  plugin._resetSessions();
  const ctx = {
    http: fakeHttp((url) => (url.includes('/pairing') ? xml('<session>sess-9</session>') : xml('<ROAPError>200</ROAPError>'))),
    secrets: { get: () => '123456' },
  };
  const device = { id: 'dev-session', host: '192.168.0.137', port: 8080, credentialId: 'cred-x' };
  assert.equal((await plugin.command(device, ctx, 'volume-up')).ok, true);
  assert.equal((await plugin.command(device, ctx, 'volume-down')).ok, true);
  const pairingCalls = ctx.http.calls.filter((call) => call.url.includes('/pairing'));
  assert.equal(pairingCalls.length, 1, 'the session is obtained once and reused');
});

test('an expired session is re-authenticated once, not surfaced as a failure', async () => {
  plugin._resetSessions();
  let pairCalls = 0;
  let commandCalls = 0;
  const ctx = {
    http: fakeHttp((url) => {
      if (url.includes('/pairing')) {
        pairCalls += 1;
        return xml('<session>sess-' + pairCalls + '</session>');
      }
      commandCalls += 1;
      return commandCalls === 1
        ? { ok: false, status: 401, headers: {}, body: '<envelope><ROAPError>401</ROAPError></envelope>' }
        : xml('<ROAPError>200</ROAPError>');
    }),
    secrets: { get: () => '123456' },
  };
  const result = await plugin.command({ id: 'dev-401', host: '192.168.0.137', credentialId: 'cred-y' }, ctx, 'volume-up');
  assert.equal(result.ok, true);
  assert.equal(pairCalls, 2);
});

test('status reports an unpaired but reachable set as online, needing pairing', async () => {
  plugin._resetSessions();
  const ctx = { http: fakeHttp(() => xml('<device><modelName>29LN470U-ZB_89</modelName></device>')) };
  const result = await plugin.status({ host: '192.168.0.137', port: 8080 }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.reachable, true);
  assert.equal(result.needsPairing, true);
  assert.equal(result.state.paired, false);
});

test('status is online for a paired set that answers rootservice', async () => {
  const ctx = {
    http: fakeHttp(() => xml('<device><modelName>29LN470U-ZB_89</modelName></device>')),
    secrets: { get: () => '123456' },
  };
  const result = await plugin.status({ host: '192.168.0.137', credentialId: 'cred-1' }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.paired, true);
  assert.equal(result.state.model, '29LN470U-ZB_89');
});

test('status is offline when the television does not answer', async () => {
  const ctx = { http: fakeHttp(() => ({ ok: false, status: 0, error: 'request timed out', headers: {}, body: '' })) };
  const result = await plugin.status({ host: '192.168.0.137', credentialId: 'cred-1' }, ctx);
  assert.equal(result.ok, false);
  assert.equal(result.reachable, false);
  assert.match(result.error, /timed out/);
});

test('probe reads the UDAP rootservice identity', async () => {
  const ctx = {
    http: fakeHttp(() =>
      xml(
        '<device><deviceType>TV</deviceType><modelName>29LN470U-ZB_89</modelName>' +
          '<friendlyName>[TV][LG]29LN470U-ZB</friendlyName><tvEvent>NC4.0 SU1</tvEvent>' +
          '<manufacturer>LG Electronics</manufacturer></device>'
      )
    ),
  };
  const result = await plugin.probe({ host: '192.168.0.137' }, ctx);
  assert.equal(result.ok, true);
  assert.equal(result.info.model, '29LN470U-ZB_89');
  assert.match(result.info.friendlyName, /LG/);
  assert.equal(result.info.tvEvent, 'NC4.0 SU1');
});
