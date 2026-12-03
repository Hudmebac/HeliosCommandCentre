'use strict';
/** MQTT broker plugin: connectivity, retained topic subscription and publish. */
const util = require('./util');
const netprobe = require('../netprobe');

const capabilities = [
  { id: 'check', label: 'Health check', destructive: false },
  {
    id: 'publish',
    label: 'Publish message',
    destructive: false,
    args: [
      { key: 'topic', label: 'Topic', type: 'text', required: true },
      { key: 'payload', label: 'Payload', type: 'text', required: true },
      { key: 'retain', label: 'Retain', type: 'boolean' },
    ],
  },
];

function brokerUrl(device) {
  if (device.baseUrl && /^mqtts?:\/\//.test(device.baseUrl)) return device.baseUrl;
  return `mqtt://${device.host}:${device.port || 1883}`;
}

async function probe(device, ctx) {
  const port = device.port || 1883;
  const result = await netprobe.tcpProbe(device.host, port, 3000);
  if (!result.open) {
    return { ok: false, reachable: false, supported: true, error: `broker port ${port} closed: ${result.error}`, capabilities };
  }
  const client = ctx.mqtt.connect(brokerUrl(device), device, ctx);
  if (!client.ok) {
    return { ok: false, reachable: true, supported: true, error: client.error || 'MQTT handshake failed', capabilities };
  }
  return {
    ok: true,
    reachable: true,
    supported: true,
    info: { protocol: 'MQTT 3.1.1', port, latencyMs: result.ms },
    capabilities,
    limitations: ['QoS 0 only', 'TLS requires a trusted certificate or explicit self-signed approval'],
  };
}

async function status(device, ctx) {
  const result = await netprobe.tcpProbe(device.host, device.port || 1883, 2500);
  const live = ctx.mqtt.status(brokerUrl(device));
  return {
    ok: result.open,
    reachable: result.open,
    latencyMs: result.ms,
    state: { broker: result.open ? 'listening' : 'closed', subscriptions: live ? live.subscriptions : 0 },
    metrics: { latencyMs: result.ms, connected: live && live.connected ? 1 : 0 },
    alerts: result.open ? [] : [{ severity: 'critical', message: 'MQTT broker not listening' }],
  };
}

async function command(device, ctx, commandId, args) {
  if (commandId === 'check') return Object.assign({ ok: true }, await status(device, ctx));
  if (commandId === 'publish') {
    const topic = args && args.topic;
    if (!topic) return { ok: false, error: 'topic required' };
    const client = ctx.mqtt.connect(brokerUrl(device), device, ctx);
    if (!client.ok) return { ok: false, error: client.error || 'broker unreachable' };
    const sent = ctx.mqtt.publish(brokerUrl(device), topic, args.payload === undefined ? '' : args.payload, { retain: Boolean(args.retain) });
    return sent ? { ok: true, message: `published to ${topic}` } : { ok: false, error: 'publish failed (not connected)' };
  }
  return { ok: false, error: `unsupported command: ${commandId}` };
}

module.exports = {
  id: 'mqtt',
  name: 'MQTT',
  version: '1.0.0',
  description: 'MQTT broker health, publish and live subscription for widgets.',
  deviceTypes: ['mqtt'],
  capabilities,
  permissions: ['network.local'],
  brokerUrl,
  probe,
  status,
  command,
};
