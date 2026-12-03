'use strict';
/** Local AI service plugin (Ollama by default). */
const util = require('./util');

const capabilities = [
  { id: 'check', label: 'Health check', destructive: false },
  { id: 'open-web', label: 'Open AI console', destructive: false, gui: true },
];

async function probe(device, ctx) {
  const base = device.baseUrl || `http://${device.host}:${device.port || 11434}`;
  const response = await ctx.http.getJson(`${base.replace(/\/$/, '')}/api/tags`, { timeoutMs: 4000 });
  const models = response.ok && response.json && Array.isArray(response.json.models)
    ? response.json.models.map((model) => model.name)
    : [];
  return {
    ok: response.ok,
    reachable: response.status > 0,
    supported: true,
    error: response.ok ? null : response.error || 'AI service did not answer',
    info: { models, base },
    capabilities,
    limitations: ['Model download and management unsupported', 'Prompts are sent only to this local endpoint'],
  };
}

async function status(device, ctx) {
  const result = await probe(device, ctx);
  return {
    ok: result.ok,
    reachable: result.reachable,
    latencyMs: null,
    state: { models: (result.info && result.info.models) || [], online: result.ok },
    metrics: { models: ((result.info && result.info.models) || []).length },
    alerts: result.ok ? [] : [{ severity: 'warning', message: result.error || 'Local AI service offline' }],
  };
}

async function command(device, ctx, commandId) {
  if (commandId === 'check') return Object.assign({ ok: true }, await status(device, ctx));
  if (commandId === 'open-web') {
    const base = device.baseUrl || `http://${device.host}:${device.port || 11434}`;
    return { ok: true, action: 'open-web', url: base };
  }
  return { ok: false, error: `unsupported command: ${commandId}` };
}

module.exports = {
  id: 'ai',
  name: 'Local AI',
  version: '1.0.0',
  description: 'Ollama-compatible local model service: availability and installed models.',
  deviceTypes: ['ai_service'],
  capabilities,
  permissions: ['network.local'],
  probe,
  status,
  command,
};
