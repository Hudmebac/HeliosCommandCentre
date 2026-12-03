'use strict';
/**
 * LG NetCast (UDAP 2.0) television plugin.
 *
 * NetCast sets (roughly 2012-2014) expose LG's Universal Discovery & Access
 * Protocol over HTTP on port 8080. Pairing is a one-time code shown on screen:
 * AuthKeyReq makes the TV display it, AuthReq trades it for a session. Commands
 * are HandleKeyInput key codes posted to /udap/api/command.
 *
 * Transport detail learned from a real NC4.0 set: the pairing POST must NOT send
 * a User-Agent. With `User-Agent: UDAP/2.0` the television answers 400 Bad
 * Request; without it, 200 OK. The UA *is* required on /udap/api/data queries
 * (rootservice.xml, volume_info), so the two header sets are kept apart.
 *
 * No root, no firmware, no credential guessing: a wrong code is simply refused.
 */

const DEFAULT_PORT = 8080;
const XML = '<?xml version="1.0" encoding="utf-8"?>';

/* Sessions are per process. Pairing hands one out; re-requesting AuthReq before
   every keypress is both slower and something some firmwares refuse once the
   key has been used, so keep the session and drop it only when the set rejects
   it. A restart falls back to AuthReq with the stored code. */
const sessions = new Map();

function sessionKey(device) {
  return [device.id || '', device.host || '', device.port || DEFAULT_PORT].join('|');
}

const KEYS = {
  power: '1',
  up: '12',
  down: '13',
  left: '14',
  right: '15',
  ok: '20',
  home: '21',
  back: '23',
  volumeUp: '24',
  volumeDown: '25',
  mute: '26',
  channelUp: '27',
  channelDown: '28',
  play: '33',
  pause: '34',
  stop: '35',
  apps: '417',
  exit: '412',
};

const capabilities = [
  { id: 'power', label: 'Power off', destructive: true, confirm: 'Turn this television off now?', key: KEYS.power },
  { id: 'volume-up', label: 'Volume up', key: KEYS.volumeUp },
  { id: 'volume-down', label: 'Volume down', key: KEYS.volumeDown },
  { id: 'mute', label: 'Mute / unmute', key: KEYS.mute },
  { id: 'channel-up', label: 'Channel up', key: KEYS.channelUp },
  { id: 'channel-down', label: 'Channel down', key: KEYS.channelDown },
  { id: 'home', label: 'Home', key: KEYS.home },
  { id: 'back', label: 'Back', key: KEYS.back },
  { id: 'ok', label: 'OK', key: KEYS.ok },
  { id: 'up', label: 'Up', key: KEYS.up },
  { id: 'down', label: 'Down', key: KEYS.down },
  { id: 'left', label: 'Left', key: KEYS.left },
  { id: 'right', label: 'Right', key: KEYS.right },
  { id: 'play', label: 'Play', key: KEYS.play },
  { id: 'pause', label: 'Pause', key: KEYS.pause },
  { id: 'stop', label: 'Stop', key: KEYS.stop },
  { id: 'apps', label: 'Apps', key: KEYS.apps },
];

const limitations = [
  'NetCast sets must be paired once with the code shown on screen',
  'The set only answers on port 8080 while it is switched on',
  'Pairing requests must not carry a User-Agent on this firmware',
  'No firmware, bootloader or root operations',
  'Only key events are exposed; channel and input control use the same key codes',
];

function baseUrl(device) {
  const port = Number(device.port) || DEFAULT_PORT;
  return 'http://' + device.host + ':' + port;
}

/* Pairing and command POSTs: atom+xml only, deliberately no User-Agent. */
function headers() {
  return { 'Content-Type': 'application/atom+xml' };
}

/* Data queries: the television only answers rootservice.xml with UDAP/2.0. */
function dataHeaders() {
  return { 'Content-Type': 'application/atom+xml', 'User-Agent': 'UDAP/2.0' };
}

function text(xml, tag) {
  const match = new RegExp('<' + tag + '>([^<]*)</' + tag + '>').exec(String(xml || ''));
  return match ? match[1].trim() : '';
}

function detailOf(body) {
  const code = text(body, 'ROAPError');
  const detail = text(body, 'ROAPErrorDetail');
  if (detail) return detail + (code ? ' (' + code + ')' : '');
  return code ? 'HTTP ' + code : '';
}

/* This firmware drops the TCP connection instead of answering when the code is
   wrong or has expired, so translate socket failures into plain language. */
function friendly(error) {
  if (!error) return '';
  if (/ECONNABORTED|ECONNRESET|hang up|EPIPE|socket/i.test(error)) return 'the television closed the connection (wrong or expired code)';
  if (/timed out|ETIMEDOUT/i.test(error)) return 'the television did not answer in time';
  if (/ENOTFOUND|EHOSTUNREACH|ECONNREFUSED|EHOSTDOWN/i.test(error)) return 'the television is not reachable at that address';
  return error;
}

async function post(device, ctx, path, body) {
  return ctx.http.request(baseUrl(device) + path, { method: 'POST', timeoutMs: 6000, headers: headers(), body });
}

async function getData(device, ctx, target) {
  return ctx.http.request(baseUrl(device) + '/udap/api/data?target=' + encodeURIComponent(target), {
    method: 'GET',
    timeoutMs: 6000,
    headers: dataHeaders(),
  });
}

function authBody(type, code) {
  return XML + '<auth><type>' + type + '</type>' + (code ? '<value>' + code + '</value>' : '') + '</auth>';
}

/* Newer firmware pairs on /udap/api/pairing, older on /roap/api/auth. Try both,
   but never let a failed attempt hide the television's own error detail. */
async function postPairing(device, ctx, body) {
  const udap = await ctx.http.request(baseUrl(device) + '/udap/api/pairing', {
    method: 'POST',
    timeoutMs: 6000,
    headers: headers(),
    body,
  });
  if (udap.ok) return udap;
  const roap = await ctx.http.request(baseUrl(device) + '/roap/api/auth', {
    method: 'POST',
    timeoutMs: 6000,
    headers: headers(),
    body,
  });
  return roap.ok ? roap : Object.assign({}, udap, { detail: detailOf(udap.body) || detailOf(roap.body) });
}

async function pair(device, ctx, extra) {
  const code = String((extra && extra.code) || '').replace(/\D/g, '').slice(0, 8);
  if (!code) {
    const response = await postPairing(device, ctx, authBody('AuthKeyReq'));
    if (!response.ok) {
      return { ok: false, error: response.error || response.detail || 'HTTP ' + response.status, capabilities };
    }
    return {
      ok: true,
      awaitingCode: true,
      capabilities,
      message: 'The television is showing a pairing code. Enter it within a minute.',
    };
  }
  const response = await postPairing(device, ctx, authBody('AuthReq', code));
  if (!response.ok) {
    const detail = detailOf(response.body) || response.detail || friendly(response.error) || 'HTTP ' + response.status;
    // A refused code usually means it expired, so ask for a fresh one and say so.
    const refreshed = await postPairing(device, ctx, authBody('AuthKeyReq'));
    return {
      ok: false,
      awaitingCode: Boolean(refreshed.ok),
      refreshed: Boolean(refreshed.ok),
      error: 'Pairing refused: ' + detail + (refreshed.ok ? '. A new code is on screen — enter it now.' : ''),
      capabilities,
    };
  }
  const session = text(response.body, 'session');
  if (!session) {
    return { ok: false, error: 'the television returned no session; the code may be wrong', capabilities };
  }
  sessions.set(sessionKey(device), session);
  if (ctx.saveDeviceSecret) ctx.saveDeviceSecret(device, 'LG NetCast pairing code', code);
  return { ok: true, paired: true, capabilities, message: 'Paired. Controls are ready.' };
}

async function sessionFor(device, ctx) {
  const key = sessionKey(device);
  const cached = sessions.get(key);
  if (cached) return { ok: true, session: cached, cached: true };
  const code = device.credentialId && ctx.secrets ? String(ctx.secrets.get(device.credentialId) || '').replace(/\D/g, '') : '';
  if (!code) return { ok: false, needsPairing: true, error: 'This television is not paired yet. Use Pair first.' };
  const response = await postPairing(device, ctx, authBody('AuthReq', code));
  if (!response.ok) {
    return {
      ok: false,
      needsPairing: true,
      error: detailOf(response.body) || response.detail || friendly(response.error) || 'pairing rejected (HTTP ' + response.status + ')',
    };
  }
  const session = text(response.body, 'session');
  if (!session) return { ok: false, needsPairing: true, error: 'the television refused the stored pairing code' };
  sessions.set(key, session);
  return { ok: true, session };
}

async function probe(device, ctx) {
  const response = await getData(device, ctx, 'rootservice.xml');
  if (!response.ok) {
    return {
      ok: false,
      reachable: false,
      supported: true,
      error: response.error || 'HTTP ' + response.status,
      capabilities,
      limitations,
    };
  }
  return {
    ok: true,
    reachable: true,
    supported: true,
    paired: Boolean(device.credentialId),
    info: {
      model: text(response.body, 'modelName'),
      friendlyName: text(response.body, 'friendlyName'),
      manufacturer: text(response.body, 'manufacturer') || 'LG Electronics',
      tvEvent: text(response.body, 'tvEvent'),
      uuid: text(response.body, 'uuid'),
    },
    capabilities,
    limitations,
  };
}

async function status(device, ctx) {
  // Reachability comes from rootservice.xml, which answers whether or not the
  // set is paired. Volume is a bonus; its absence must not mark the TV offline.
  const rootservice = await getData(device, ctx, 'rootservice.xml');
  if (!rootservice.ok) {
    return {
      ok: false,
      reachable: false,
      needsPairing: !device.credentialId,
      error: rootservice.error || 'the television did not answer on port ' + (device.port || DEFAULT_PORT),
      alerts: [],
      capabilities,
    };
  }
  const model = text(rootservice.body, 'modelName') || text(rootservice.body, 'friendlyName');
  if (!device.credentialId) {
    // Reachable is not the same as controllable. An unpaired set is online and
    // readable, so report it online and let the pairing notice carry the fix.
    return {
      ok: true,
      reachable: true,
      paired: false,
      needsPairing: true,
      state: { model, paired: false },
      error: '',
      alerts: [{ severity: 'info', message: 'Pair the television to enable controls' }],
      capabilities,
    };
  }
  const volume = await getData(device, ctx, 'volume_info');
  const state = { model, paired: true };
  const metrics = {};
  if (volume.ok) {
    state.volume = Number(text(volume.body, 'level')) || 0;
    state.muted = text(volume.body, 'mute') === 'true';
    metrics.volume = state.volume;
  }
  return { ok: true, reachable: true, paired: true, state, metrics, alerts: [], capabilities };
}

function commandBody(session, key) {
  return XML + '<command><session>' + session + '</session><type>HandleKeyInput</type><value>' + key + '</value></command>';
}

async function command(device, ctx, commandId) {
  const capability = capabilities.find((entry) => entry.id === commandId);
  if (!capability) return { ok: false, error: 'unsupported command: ' + commandId };
  if (!ctx.secrets) return { ok: false, needsPairing: true, error: 'no secret store is available in this context' };
  const session = await sessionFor(device, ctx);
  if (!session.ok) return session;
  let response = await post(device, ctx, '/udap/api/command', commandBody(session.session, capability.key));
  // A session handed out at pairing can expire. Re-authenticate once rather
  // than making the user pair again for a keypress.
  if (response.status === 401 || /session/i.test(detailOf(response.body))) {
    sessions.delete(sessionKey(device));
    const fresh = await sessionFor(device, ctx);
    if (fresh.ok) response = await post(device, ctx, '/udap/api/command', commandBody(fresh.session, capability.key));
  }
  if (!response.ok) {
    return {
      ok: false,
      needsPairing: response.status === 401,
      error: detailOf(response.body) || response.error || 'HTTP ' + response.status,
    };
  }
  return { ok: true, message: capability.label + ' sent' };
}

module.exports = {
  id: 'lgtvnetcast',
  name: 'LG NetCast (UDAP)',
  version: '1.2.0',
  description: 'LG NetCast televisions (2012-2014) over LG UDAP 2.0 on port 8080. Pair once, then key control.',
  deviceTypes: ['tv_lg'],
  capabilities,
  limitations,
  permissions: ['network.local'],
  pairing: true,
  pair,
  probe,
  status,
  command,
  /* Test hook: the session cache is process-wide by design. */
  _resetSessions: () => sessions.clear(),
};
