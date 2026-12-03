'use strict';
/**
 * Helios AI bridge.
 *
 * Local-first: points at Ollama on this machine by default. No cloud endpoint
 * is configured and no telemetry is sent. The assistant can read state and
 * propose widgets, dashboards and fixes; it cannot execute a command. Anything
 * destructive still needs an explicit confirmation token from the operator.
 */
const schema = require('../shared/schema');
const http = require('./http');

const SYSTEM_PROMPT = [
  'You are Helios, the assistant inside a local-first Windows command centre for home network devices.',
  'Rules: never claim an action was performed; you may only advise. Never propose destructive device actions without asking for confirmation.',
  'Be concise and concrete. Prefer numbers, device names and next steps. If information is missing, say what is missing.',
  'Never invent CLI tools, scripts or commands. If asked to control a device, say you cannot execute commands and point to Alexa → Voice control (typed or spoken).',
].join(' ');

function createAiService(deps) {
  const store = deps.store;
  const log = deps.log || (() => {});

  function settings() {
    return store.get().settings.ai;
  }

  function normaliseBase(base) {
    return String(base || '').replace(/\/$/, '');
  }

  async function status() {
    const config = settings();
    const base = normaliseBase(config.baseUrl);
    const started = Date.now();
    if (!base) return { reachable: false, provider: config.provider, error: 'No AI endpoint configured', models: [] };
    const response = await http.getJson(`${base}${config.provider === 'openai' ? '/v1/models' : '/api/tags'}`, {
      timeoutMs: 3500,
    });
    const models =
      response.ok && response.json
        ? config.provider === 'openai'
          ? (response.json.data || []).map((model) => model.id)
          : (response.json.models || []).map((model) => model.name)
        : [];
    return {
      reachable: Boolean(response.ok),
      provider: config.provider,
      baseUrl: base,
      model: config.model,
      models,
      modelInstalled: models.some((name) => String(name).split(':')[0] === String(config.model).split(':')[0]),
      latencyMs: Date.now() - started,
      detail: response.ok ? `${models.length} model(s) available` : response.error || `HTTP ${response.status}`,
    };
  }

  async function chat(messages, options) {
    const config = settings();
    const opts = options || {};
    const base = normaliseBase(config.baseUrl);
    if (!base) return { ok: false, error: 'No local AI endpoint configured. Add one in Settings → AI.' };
    const history = (Array.isArray(messages) ? messages : [])
      .filter((message) => message && message.content)
      .slice(-12)
      .map((message) => ({
        role: message.role === 'assistant' ? 'assistant' : 'user',
        content: String(message.content).slice(0, 8000),
      }));
    const payloadMessages = [{ role: 'system', content: `${SYSTEM_PROMPT} ${opts.context ? `Live context: ${String(opts.context).slice(0, 6000)}` : ''}` }, ...history];
    const started = Date.now();

    if (config.provider === 'openai') {
      const response = await http.request(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: config.model, messages: payloadMessages, temperature: opts.temperature || 0.4, max_tokens: opts.maxTokens || 900 }),
        timeoutMs: config.timeoutMs || 45000,
      });
      if (!response.ok || !response.json) {
        return { ok: false, error: response.error || `Local AI returned HTTP ${response.status}`, ms: Date.now() - started };
      }
      const content = response.json.choices && response.json.choices[0] && response.json.choices[0].message
        ? response.json.choices[0].message.content
        : '';
      return { ok: Boolean(content), content, model: config.model, ms: Date.now() - started, error: content ? null : 'empty response' };
    }

    const response = await http.request(`${base}/api/chat`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: config.model,
        messages: payloadMessages,
        stream: false,
        // Thinking models can spend the whole token budget on hidden reasoning
        // and return an empty answer. Ask Ollama for the answer directly.
        think: false,
        options: { temperature: opts.temperature || 0.4, num_predict: opts.maxTokens || 900 },
      }),
      timeoutMs: config.timeoutMs || 60000,
    });
    if (!response.ok || !response.json) {
      return {
        ok: false,
        error:
          response.status === 404
            ? `Model "${config.model}" is not installed. Run: ollama pull ${config.model}`
            : response.error || `Local AI returned HTTP ${response.status}`,
        ms: Date.now() - started,
      };
    }
    const message = response.json.message || {};
    const content = message.content ? String(message.content) : '';
    const usedThinking = !content && Boolean(message.thinking);
    const evalCount = response.json.eval_count || 0;
    const evalDuration = response.json.eval_duration ? response.json.eval_duration / 1e9 : 0;
    return {
      ok: Boolean(content),
      content,
      model: config.model,
      ms: Date.now() - started,
      tokens: evalCount,
      tokensPerSecond: evalDuration > 0 ? Math.round((evalCount / evalDuration) * 10) / 10 : null,
      error: content
        ? null
        : usedThinking
          ? 'The model spent its whole reply on hidden reasoning and returned no answer. Choose a non-thinking model, or turn thinking off for this one.'
          : 'empty response',
    };
  }

  /**
   * Deterministic widget proposal (no model required). The assistant asks the
   * local model only when the user wants prose; this function is the reliable
   * path for "make me a widget for X".
   */
  function proposeWidget(description) {
    const text = String(description || '').toLowerCase();
    const urlMatch = /(https?:\/\/[^\s"']+|wss?:\/\/[^\s"']+|mqtt:\/\/[^\s"']+)/i.exec(text);
    const quoted = /["“']([^"”']{2,60})["”']/.exec(description || '');
    const label = quoted ? quoted[1] : '';
    const needs = [];
    let kind = 'label';
    let config = {};

    if (/camera|doorbell|feed|snapshot|nvr/.test(text)) {
      kind = 'camera';
      config = { mode: 'snapshot', refreshSec: 0.5 };
      needs.push('Attach a camera device, or paste a snapshot/MJPEG URL');
    } else if (/thermostat|climate|heating|temperature/.test(text)) {
      kind = /target|setpoint|control/.test(text) ? 'thermostat' : 'gauge';
      config = kind === 'gauge' ? { unit: '°C', min: 0, max: 40, warnAt: 28, critAt: 32, intervalSec: 15 } : { unit: '°C', min: 5, max: 30 };
      needs.push('Set the value path (JSON) or select a Home Assistant entity');
    } else if (/power|energy|solar|battery|watt|consumption/.test(text)) {
      kind = /gauge|dial/.test(text) ? 'gauge' : 'graph';
      config = { unit: 'W', samples: 60, intervalSec: 20, source: 'http' };
      needs.push('Paste the JSON endpoint and the value path');
    } else if (/bandwidth|network|latency|router|switch/.test(text)) {
      kind = 'network';
      config = { ports: '80,443', showPorts: true };
      needs.push('Set the host to monitor');
    } else if (/light|lamp|plug|switch|socket/.test(text)) {
      kind = 'switch';
      config = { transport: 'http', label: label || 'Switch', onPayload: 'ON', offPayload: 'OFF' };
      needs.push('Add the state/control URLs or MQTT topic');
    } else if (/alert|warning|event|alarm/.test(text)) {
      kind = 'alerts';
      config = { severity: 'warning', limit: 6 };
    } else if (/weather|json|api|feed|list/.test(text)) {
      kind = 'json-feed';
      config = { itemsPath: '', titlePath: 'name', valuePath: 'value', limit: 8, intervalSec: 30 };
      needs.push('Paste the JSON URL');
    } else if (/web|router|admin|nas|dashboard|embed|iframe/.test(text)) {
      kind = 'embed';
      config = { url: urlMatch ? urlMatch[1] : '', reloadMinutes: 0 };
      needs.push('Confirm the URL to embed');
    } else if (/ai|agent|model/.test(text)) {
      kind = 'ai';
      config = { prompt: '', showModel: true };
    } else if (/clock|time/.test(text)) {
      kind = 'clock';
      config = { showSeconds: true };
    } else if (/media|tv|now playing|film|music/.test(text)) {
      kind = 'media';
      config = { showArtwork: true, showTransport: true };
      needs.push('Attach a TV or streaming device');
    }

    if (urlMatch && config.url === undefined && ['graph', 'gauge', 'json-feed', 'indicator', 'label', 'chart'].includes(kind)) {
      config.url = urlMatch[1];
    }
    const widget = schema.makeWidget(kind, {
      title: label || (kind === 'camera' ? 'Camera' : kind === 'gauge' ? 'Reading' : 'New widget'),
      config,
    });
    return {
      ok: true,
      method: 'local heuristics',
      confidence: needs.length ? 0.55 : 0.8,
      widget,
      missing: needs,
      explanation: `Created a ${kind} widget. ${needs.length ? needs.join('. ') + '.' : 'All required fields have defaults; open Widget Studio to refine it.'}`,
    };
  }

  /** A grounded briefing built from telemetry, no model required. */
  function briefing(context) {
    const ctx = context || {};
    const devices = Array.isArray(ctx.devices) ? ctx.devices : [];
    const online = devices.filter((device) => device.ok);
    const offline = devices.filter((device) => !device.ok && device.checkedAt);
    const alerts = Array.isArray(ctx.alerts) ? ctx.alerts.slice(0, 5) : [];
    const lines = [
      `Helios briefing · ${new Date().toLocaleString()}`,
      '',
      `Devices: ${online.length} of ${devices.length} reporting normally.`,
    ];
    if (offline.length) lines.push(`Not responding: ${offline.map((device) => device.name).join(', ')}.`);
    if (alerts.length) {
      lines.push('', 'Recent alerts:');
      for (const alert of alerts) lines.push(`- [${alert.severity}] ${alert.message}`);
    }
    const ai = ctx.ai || null;
    if (ai) lines.push('', `Local AI: ${ai.reachable ? `online (${ai.models.length} models)` : `offline — ${ai.detail || 'unreachable'}`}.`);
    lines.push('', 'Next: open Discovery to check for new devices, or review the Security dashboard.');
    return lines.join('\n');
  }

  async function diagnose(context) {
    const briefingText = briefing(context);
    const result = await chat(
      [{ role: 'user', content: `Here is the current state of my home network:\n\n${briefingText}\n\nList the three most useful things to check, with the specific evidence you used. Do not invent devices.` }],
      { context: JSON.stringify(context || {}).slice(0, 4000) }
    );
    return Object.assign({ briefing: briefingText }, result);
  }

  return { status, chat, proposeWidget, briefing, diagnose, settings: () => settings() };
}

module.exports = { createAiService, SYSTEM_PROMPT };
