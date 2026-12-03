'use strict';
/**
 * Widget data sources executed in the main process.
 *
 * The renderer never performs a network request, so credentials and
 * self-signed TLS decisions stay out of the web layer.
 */
const schema = require('../shared/schema');

function createDataSourceService(deps) {
  const { http, mqtt, log } = deps;
  const cache = new Map();
  const logFn = log || (() => {});

  function cacheKey(widget) {
    return `${widget.id}:${widget.config && widget.config.url ? widget.config.url : ''}`;
  }

  function intervalFor(widget) {
    const seconds = schema.asNumber(widget.config && widget.config.intervalSec);
    return Math.max(5, seconds === null ? 15 : seconds) * 1000;
  }

  /** Read a numeric or text value for a widget. */
  async function read(widget, options) {
    const opts = options || {};
    const config = widget.config || {};
    const source = config.source || (config.url ? 'http' : 'static');
    const key = cacheKey(widget);
    const now = Date.now();
    const cached = cache.get(key);
    if (!opts.force && cached && now - cached.at < intervalFor(widget)) {
      return cached.value;
    }

    let value;
    if (source === 'static') {
      value = { ok: true, value: config.text !== undefined ? config.text : config.label || '', at: now };
    } else if (source === 'http') {
      if (!config.url) {
        value = { ok: false, error: 'No URL configured', at: now };
      } else {
        const response = await http.getJson(config.url, {
          timeoutMs: 8000,
          allowSelfSigned: Boolean(config.allowSelfSigned),
          method: config.method || 'GET',
          body: config.body,
        });
        if (!response.ok) value = { ok: false, error: response.error || `HTTP ${response.status}`, at: now };
        else {
          const raw = schema.readPath(response.json, config.jsonPath);
          const number = schema.asNumber(raw);
          value = {
            ok: true,
            raw,
            value: number !== null ? number : raw,
            number,
            at: now,
            latencyMs: response.ms,
          };
        }
      }
    } else if (source === 'mqtt') {
      const brokerUrl = config.brokerUrl || '';
      const topic = config.topic || '';
      const latest = mqtt.getValue(brokerUrl, topic);
      if (!latest) value = { ok: false, error: 'No MQTT message received yet', pending: true, at: now };
      else {
        let raw = latest.value;
        try {
          raw = JSON.parse(latest.value);
        } catch {
          /* plain text payload */
        }
        const path = config.valuePath ? raw : null;
        const picked = path ? schema.readPath(raw, config.valuePath) : raw;
        value = { ok: true, raw: picked, value: picked, number: schema.asNumber(picked), at: latest.at };
      }
    } else if (source === 'ai' || source === 'device') {
      value = { ok: false, error: 'This source is served by the device or AI panel', at: now };
    } else {
      value = { ok: false, error: `Unsupported source: ${source}`, at: now };
    }

    cache.set(key, { at: now, value });
    return value;
  }

  async function snapshotUrl(url, options) {
    const result = await http.snapshot(url, Object.assign({ timeoutMs: 9000, allowSelfSigned: true }, options || {}));
    return result;
  }

  function clear(widgetId) {
    for (const key of [...cache.keys()]) if (key.startsWith(`${widgetId}:`)) cache.delete(key);
  }

  function clearAll() {
    cache.clear();
  }

  /** Start a WebSocket feed for a widget; returns a stop function. */
  function startWebSocket(widget, onData, onError) {
    const url = widget.config && widget.config.url;
    if (!url) {
      onError('No WebSocket URL configured');
      return () => {};
    }
    if (typeof WebSocket === 'undefined') {
      onError('This runtime has no WebSocket client');
      return () => {};
    }
    let socket;
    let closed = false;
    let retry = null;
    const open = () => {
      if (closed) return;
      try {
        socket = new WebSocket(url);
      } catch (error) {
        onError(error.message);
        return;
      }
      socket.addEventListener('open', () => onData({ status: 'open' }));
      socket.addEventListener('message', (event) => {
        let payload = event.data;
        try {
          payload = JSON.parse(String(event.data));
        } catch {
          /* text payload */
        }
        const path = widget.config && widget.config.valuePath;
        const picked = path ? schema.readPath(payload, path) : payload;
        onData({ value: picked, number: schema.asNumber(picked), at: Date.now() });
      });
      socket.addEventListener('error', () => onError('WebSocket error'));
      socket.addEventListener('close', () => {
        if (!closed) {
          onData({ status: 'closed' });
          retry = setTimeout(open, 5000);
        }
      });
    };
    open();
    return () => {
      closed = true;
      if (retry) clearTimeout(retry);
      try {
        socket.close();
      } catch {
        /* ignore */
      }
      logFn(`websocket feed stopped: ${url}`);
    };
  }

  return { read, snapshotUrl, clear, clearAll, startWebSocket };
}

module.exports = { createDataSourceService };
