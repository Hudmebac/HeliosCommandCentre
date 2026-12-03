'use strict';
/**
 * Amazon Echo / Alexa plugin.
 *
 * What it does: presence and hardware identity. Echo devices answer UPnP on
 * 49152 (friendlyName, modelName, serial) and some expose a local endpoint on
 * 4070, which is only useful with an Amazon-issued token that Helios does not
 * ask for.
 *
 * What it deliberately does not do: speak, announce, run routines, or read the
 * Amazon account. Amazon publishes no unauthenticated local voice API, so the
 * commands below refuse those requests with a reason instead of failing
 * mysteriously later.
 */
const net = require('node:net');
const util = require('./util');

const DEFAULT_PORTS = [4070, 8080];
const UPnP_PORT = 49152;
const CONSOLE_URL = 'https://alexa.amazon.co.uk/';

const capabilities = [
  { id: 'check', label: 'Health check', destructive: false },
  { id: 'open-console', label: 'Open Alexa console', destructive: false, gui: true },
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
    socket.setTimeout(timeoutMs || 900);
    socket.once('connect', () => finish(true));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
  });
}

function textOf(xml, tag) {
  const match = new RegExp(`<${tag}[^>]*>([^<]{0,200})</${tag}>`, 'i').exec(String(xml || ''));
  return match ? match[1].trim() : '';
}

function parseDescription(xml) {
  return {
    friendlyName: textOf(xml, 'friendlyName'),
    modelName: textOf(xml, 'modelName'),
    modelNumber: textOf(xml, 'modelNumber'),
    manufacturer: textOf(xml, 'manufacturer'),
    serialNumber: textOf(xml, 'serialNumber'),
    deviceType: textOf(xml, 'deviceType'),
  };
}

function descriptionUrlFor(device) {
  const configured = device.capabilities && device.capabilities.descriptionUrl;
  if (configured) return String(configured);
  return `http://${device.host}:${UPnP_PORT}/description.xml`;
}

async function readDescription(device, ctx) {
  const response = await ctx.http.request(descriptionUrlFor(device), {
    timeoutMs: 4000,
    allowSelfSigned: true,
  });
  if (!response || !response.ok) {
    return { ok: false, error: response ? response.error || `HTTP ${response.status}` : 'no response' };
  }
  const parsed = parseDescription(response.body);
  return { ok: Boolean(parsed.friendlyName || parsed.modelName || parsed.manufacturer), info: parsed };
}

async function probe(device, ctx) {
  const configured = Array.isArray(device.capabilities && device.capabilities.localPorts)
    ? device.capabilities.localPorts.map(Number).filter(Boolean)
    : DEFAULT_PORTS;
  const [portChecks, description] = await Promise.all([
    Promise.all(configured.map((port) => tcpCheck(device.host, port))),
    readDescription(device, ctx),
  ]);
  const open = portChecks.filter((check) => check.open);
  const reachable = open.length > 0 || description.ok;
  const info = Object.assign(
    {
      descriptionUrl: descriptionUrlFor(device),
      localPortsOpen: open.map((check) => check.port),
      localApiPortOpen: open.some((check) => check.port === 4070),
    },
    description.info || {}
  );
  return {
    ok: reachable,
    reachable,
    latencyMs: open.length ? Math.min(...open.map((check) => check.ms)) : null,
    info,
    capabilities,
    limitations: [
      'No voice, announcement or routine control: Amazon exposes no unauthenticated local API.',
      'Port 4070 is reported only as open; using it requires an Amazon-issued token that Helios will not extract.',
      'Firmware and account details are not exposed locally.',
    ],
    error: reachable ? null : description.error || 'Echo did not answer UPnP or its local ports',
  };
}

async function status(device, ctx) {
  const result = await probe(device, ctx);
  return {
    ok: result.ok,
    reachable: result.reachable,
    latencyMs: result.latencyMs,
    state: {
      model: (result.info && result.info.modelName) || device.model || '',
      localApiPortOpen: Boolean(result.info && result.info.localApiPortOpen),
    },
    metrics: {
      localApiPortOpen: result.info && result.info.localApiPortOpen ? 1 : 0,
    },
    alerts: result.ok ? [] : [{ severity: 'warning', message: result.error || 'Echo did not answer' }],
    detail: result.info,
  };
}

async function command(device, ctx, commandId) {
  if (commandId === 'check') return Object.assign({ ok: true }, await status(device, ctx));
  if (commandId === 'open-console') {
    const url = (device.capabilities && device.capabilities.alexaConsoleUrl) || CONSOLE_URL;
    return { ok: true, action: 'open-web', url };
  }
  if (['speak', 'announce', 'routine', 'volume'].includes(commandId)) {
    return {
      ok: false,
      error:
        'Amazon does not publish a local voice/announcement API. Use the Alexa app or an Echo device; Helios will not store an Amazon account to fake one.',
    };
  }
  return { ok: false, error: `unsupported command: ${commandId}` };
}

module.exports = {
  id: 'alexa',
  name: 'Amazon Echo / Alexa',
  version: '1.0.0',
  description:
    'Detects Echo hardware via UPnP and local ports, and records which Alexa skill really controls each device. Monitoring and guidance only — no cloud account.',
  deviceTypes: ['alexa'],
  capabilities,
  permissions: ['network.local'],
  limitations: [
    'No voice control, announcements or routine execution.',
    'Alexa skills are documented, not invoked: Helios stores no Amazon credentials.',
  ],
  probe,
  status,
  command,
};
