'use strict';
/**
 * Sky Q / Sky Glass / Sky Stream plugin.
 *
 * Sky Q boxes expose two local, unauthenticated services that their own apps
 * use: a REST/JSON interface on port 9006 (/as/system/information) and a small
 * binary remote-control socket on 49160 (5900 on pre-Q060 firmware). Together
 * they give real identity, power state and remote-key control with no account.
 *
 * Sky Stream pucks and some Glass units expose only part of this: they are
 * identified and monitored, and the plugin says which port is missing instead of
 * pretending a key was sent.
 */
const net = require('node:net');
const util = require('./util');

const INFO_PORT = 9006;
const REMOTE_PORTS = [49160, 5900];
// Sky Stream / Sky Glass expose the RICS service on 8091. It is mTLS-only and
// needs the Sky Remote app's client certificate, so it is identified, not used
// to bypass authentication.
const RICS_PORT = 8091;

const KEYCODES = {
  power: 0,
  select: 1,
  back: 2,
  dismiss: 2,
  'channel-up': 6,
  'channel-down': 7,
  home: 11,
  'tv-guide': 11,
  up: 16,
  down: 17,
  left: 18,
  right: 19,
  play: 64,
  pause: 65,
  stop: 66,
  record: 67,
  'fast-forward': 69,
  rewind: 71,
  sky: 241,
};

const capabilities = [
  { id: 'check', label: 'Health check', destructive: false },
  { id: 'power', label: 'Power / standby', destructive: false },
  { id: 'home', label: 'Home', destructive: false },
  { id: 'tv-guide', label: 'TV guide', destructive: false },
  { id: 'up', label: 'Up', destructive: false },
  { id: 'down', label: 'Down', destructive: false },
  { id: 'left', label: 'Left', destructive: false },
  { id: 'right', label: 'Right', destructive: false },
  { id: 'select', label: 'Select', destructive: false },
  { id: 'back', label: 'Back', destructive: false },
  { id: 'play', label: 'Play', destructive: false },
  { id: 'pause', label: 'Pause', destructive: false },
  { id: 'channel-up', label: 'Channel up', destructive: false },
  { id: 'channel-down', label: 'Channel down', destructive: false },
];

const LIMITATIONS = [
  'Sky Stream pucks and some Glass units do not run the Q REST/remote services; their 8091 service needs the vendor client certificate, so they are monitored only.',
  'Remote keys are ignored while the box is in standby: send power first.',
  'No EPG, recording management or cloud account access.',
];

function tcpCheck(host, port, timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const socket = net.connect({ host, port });
    const finish = (open) => {
      socket.removeAllListeners();
      socket.destroy();
      resolve({ port, open, ms: Date.now() - started });
    };
    socket.setTimeout(timeoutMs || 1200);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

async function readInfo(device, ctx) {
  const port = Number((device.capabilities && device.capabilities.infoPort) || device.port) || INFO_PORT;
  const url = `http://${device.host}:${port}/as/system/information`;
  const response = await ctx.http.request(url, { timeoutMs: 3500, allowSelfSigned: true });
  if (!response.ok) return { ok: false, error: response.error || `HTTP ${response.status}`, url };
  let data = response.json;
  if (!data) {
    // Some firmware answers XML; keep the useful fields rather than failing.
    const tag = (name) => {
      const match = new RegExp(`<${name}>([^<]*)</${name}>`, 'i').exec(String(response.body || ''));
      return match ? match[1].trim() : '';
    };
    data = {
      manufacturer: tag('manufacturer'),
      hardwareModel: tag('hardwareModel'),
      modelNumber: tag('modelNumber'),
      serialNumber: tag('serialNumber'),
      ASVersion: tag('ASVersion'),
      powerStatus: tag('powerStatus'),
    };
  }
  const attributes = data.attributes && typeof data.attributes === 'object' ? data.attributes : data;
  return {
    ok: true,
    url,
    info: {
      manufacturer: attributes.manufacturer || 'Sky',
      model: attributes.hardwareModel || attributes.modelNumber || '',
      modelNumber: attributes.modelNumber || '',
      hardware: attributes.hardwareName || '',
      serialNumber: attributes.serialNumber || '',
      firmware: attributes.ASVersion || attributes.versionNumber || '',
      deviceType: attributes.deviceType || '',
      powerState: String(attributes.powerStatus || attributes.powerState || '').toLowerCase(),
      uhd: Boolean(attributes.uhdCapable),
    },
  };
}

/**
 * Sky's remote socket: the box sends 12 bytes, we echo them, it sends 1 byte, we
 * echo that, then the 8-byte key packet is written twice (the second copy with
 * its length byte cleared).
 */
function sendKey(device, code, port, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    let received = Buffer.alloc(0);
    let stage = 0;
    const socket = net.connect({ host: device.host, port });
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!socket.destroyed) socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => finish({ ok: false, error: `Sky box did not answer on ${port}` }), timeoutMs || 4500);
    const send = () => {
      const packet = Buffer.from([4, 1, 0, 0, 0, 0, (224 + Math.floor(code / 16)) & 0xff, code % 16]);
      const repeated = Buffer.from(packet);
      repeated[1] = 0;
      socket.write(packet);
      socket.write(repeated);
      socket.end();
      finish({ ok: true, port });
    };
    socket.on('connect', () => {});
    socket.on('data', (chunk) => {
      received = Buffer.concat([received, chunk]);
      if (stage === 0 && received.length >= 12) {
        socket.write(received.slice(0, 12));
        received = received.slice(12);
        stage = 1;
      }
      if (stage === 1 && received.length >= 1) {
        socket.write(received.slice(0, 1));
        stage = 2;
        send();
      }
    });
    socket.on('error', (error) => finish({ ok: false, error: error.message }));
  });
}

async function probe(device, ctx) {
  const ports = Array.isArray(device.capabilities && device.capabilities.remotePorts)
    ? device.capabilities.remotePorts.map(Number).filter(Boolean)
    : REMOTE_PORTS;
  const ricsPort = Number(device.capabilities && device.capabilities.ricsPort) || RICS_PORT;
  const [info, checks, rics] = await Promise.all([
    readInfo(device, ctx),
    Promise.all(ports.map((port) => tcpCheck(device.host, port))),
    tcpCheck(device.host, ricsPort),
  ]);
  const open = checks.filter((check) => check.open);
  const reachable = info.ok || open.length > 0 || rics.open;
  if (!reachable) {
    return {
      ok: false,
      reachable: false,
      supported: true,
      error: info.error || 'Sky box did not answer on 9006 or the remote port',
      capabilities,
      limitations: LIMITATIONS,
    };
  }
  return {
    ok: true,
    reachable: true,
    supported: open.length > 0,
    controllable: open.length > 0,
    info: Object.assign({}, info.info || {}, {
      restPort: info.ok ? INFO_PORT : null,
      remotePort: open.length ? open[0].port : null,
      ricsPort: rics.open ? ricsPort : null,
      transport: open.length ? 'sky-rest+remote' : rics.open ? 'sky-rics' : 'sky-rest',
    }),
    capabilities,
    limitations: open.length
      ? LIMITATIONS
      : rics.open
        ? [
            LIMITATIONS[0],
            'Port 8091 (RICS) is open: this is a Sky Stream/Glass unit. Local key control there requires mutual TLS with the Sky Remote app client certificate, which Helios deliberately does not bundle or extract.',
            'Helios can monitor reachability only; use the Sky remote or the Sky app for control.',
          ]
        : [LIMITATIONS[0], 'No remote port answered: this looks like a Sky Stream/Glass unit, monitored only.'],
  };
}

async function status(device, ctx) {
  const result = await probe(device, ctx);
  if (!result.ok) {
    return { ok: false, reachable: false, error: result.error, alerts: [{ severity: 'warning', message: result.error }] };
  }
  const info = result.info || {};
  return {
    ok: true,
    reachable: true,
    state: {
      power: info.powerState === 'standby' || info.powerState === 'off' ? 'standby' : info.powerState === 'on' ? 'on' : 'unknown',
      model: info.model || '',
      controllable: Boolean(result.controllable),
    },
    metrics: { remotePort: info.remotePort || 0 },
    alerts: result.controllable
      ? []
      : [{ severity: 'info', message: 'Sky REST answered but no remote-control port is open (typical of Sky Stream). Monitoring only.' }],
    detail: info,
  };
}

async function command(device, ctx, commandId) {
  if (commandId === 'check') return Object.assign({ ok: true }, await status(device, ctx));
  const code = KEYCODES[commandId];
  if (code === undefined) return { ok: false, error: `unsupported command: ${commandId}` };
  const ports = Array.isArray(device.capabilities && device.capabilities.remotePorts)
    ? device.capabilities.remotePorts.map(Number).filter(Boolean)
    : REMOTE_PORTS;
  let lastError = '';
  for (const port of ports) {
    const result = await sendKey(device, code, port, 4000);
    if (result.ok) return { ok: true, message: `${commandId} sent to the Sky box`, port };
    lastError = result.error;
  }
  return {
    ok: false,
    error: `${lastError || 'no remote port answered'}. Sky Stream units expose no local remote socket; use the Sky remote.`,
  };
}

module.exports = {
  id: 'sky',
  name: 'Sky Q / Sky Stream',
  version: '1.1.0',
  description:
    'Sky Q boxes over the local REST and remote-key ports: identity, power state and remote control. Sky Stream is identified and monitored.',
  deviceTypes: ['sky'],
  capabilities,
  permissions: ['network.local'],
  probe,
  status,
  command,
  limitations: LIMITATIONS,
  _codec: { sendKey, KEYCODES, RICS_PORT },
};
