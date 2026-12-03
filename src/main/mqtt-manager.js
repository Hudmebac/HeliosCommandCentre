'use strict';
/**
 * Shared MQTT connections.
 *
 * Widgets and the MQTT plugin must not each open their own broker session, so
 * connections are keyed by broker URL and reused. Subscriptions fan out to any
 * number of listeners in the main process.
 */
const { MqttClient } = require('./mqtt');

function credentialFor(device, secrets) {
  if (!device || !device.credentialId || !secrets) return {};
  const raw = secrets.get(device.credentialId);
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return { username: parsed.username || '', password: parsed.password || '' };
  } catch {
    return {};
  }
}

function createMqttManager(options) {
  const opts = options || {};
  const secrets = opts.secrets;
  const connections = new Map();
  const values = new Map();
  const log = opts.log || (() => {});

  function key(url) {
    return String(url || '').replace(/\/$/, '');
  }

  function valueKey(url, topic) {
    return `${key(url)}|${topic}`;
  }

  function status(url) {
    const entry = connections.get(key(url));
    if (!entry) return null;
    return { connected: entry.client.connected, subscriptions: entry.subscriptions.size, url: key(url) };
  }

  function ensure(url, device) {
    const id = key(url);
    const existing = connections.get(id);
    if (existing) {
      if (existing.client.connected || existing.pending) return existing;
      if (existing.client && !existing.failed) return existing;
    }
    const cred = credentialFor(device, secrets);
    const client = new MqttClient({
      url: id,
      username: cred.username || undefined,
      password: cred.password || undefined,
      reconnect: true,
      reconnectMs: 5000,
      keepAlive: 30,
    });
    const entry = { client, subscriptions: new Map(), listeners: new Map(), pending: null, failed: false };
    client.on('message', (topic, payload) => {
      const composite = valueKey(id, topic);
      values.set(composite, { value: payload, at: Date.now() });
      const exact = entry.listeners.get(topic) || [];
      for (const listener of exact) {
        try {
          listener(topic, payload);
        } catch (error) {
          log(`mqtt listener error: ${error.message}`);
        }
      }
      for (const [filter, listeners] of entry.listeners) {
        if (filter === topic || filter.endsWith('/#')) {
          const prefix = filter.slice(0, -2);
          if (topic.startsWith(prefix)) {
            for (const listener of listeners) {
              try {
                listener(topic, payload);
              } catch (error) {
                log(`mqtt listener error: ${error.message}`);
              }
            }
          }
        }
      }
    });
    client.on('error', (error) => log(`mqtt ${id}: ${error.message}`));
    client.on('close', () => log(`mqtt ${id}: connection closed`));
    connections.set(id, entry);
    return entry;
  }

  /** Connect and wait for CONNACK, with a bounded wait. */
  async function connect(url, device, timeoutMs) {
    const entry = ensure(url, device);
    if (entry.client.connected) return { ok: true, reused: true };
    if (entry.pending) return entry.pending;
    entry.pending = (async () => {
      try {
        await Promise.race([
          entry.client.connect(),
          new Promise((resolve, reject) => setTimeout(() => reject(new Error('MQTT connect timeout')), timeoutMs || 8000)),
        ]);
        entry.failed = false;
        for (const [topic] of entry.subscriptions) entry.client.subscribe(topic, 0);
        return { ok: true };
      } catch (error) {
        entry.failed = true;
        return { ok: false, error: error.message };
      } finally {
        entry.pending = null;
      }
    })();
    return entry.pending;
  }

  function subscribeSync(url, topic, listener) {
    const entry = ensure(url);
    const list = entry.listeners.get(topic) || [];
    list.push(listener);
    entry.listeners.set(topic, list);
    entry.subscriptions.set(topic, true);
    if (entry.client.connected) entry.client.subscribe(topic, 0);
    return () => {
      const current = entry.listeners.get(topic) || [];
      const next = current.filter((item) => item !== listener);
      if (next.length) entry.listeners.set(topic, next);
      else {
        entry.listeners.delete(topic);
        entry.subscriptions.delete(topic);
      }
      return true;
    };
  }

  async function subscribe(url, topic, device, listener) {
    const connection = await connect(url, device);
    if (!connection.ok) return { ok: false, error: connection.error };
    const unsubscribe = subscribeSync(url, topic, listener);
    return { ok: true, unsubscribe };
  }

  function publish(url, topic, payload, options) {
    const entry = connections.get(key(url));
    if (!entry || !entry.client.connected) return false;
    return entry.client.publish(topic, payload, options || {});
  }

  function getValue(url, topic) {
    return values.get(valueKey(url, topic)) || null;
  }

  function getValues(prefix) {
    const out = {};
    for (const [composite, item] of values) {
      if (!prefix || composite.startsWith(prefix)) out[composite] = item;
    }
    return out;
  }

  function closeAll() {
    for (const entry of connections.values()) {
      try {
        entry.client.close();
      } catch {
        /* ignore */
      }
    }
    connections.clear();
  }

  return { connect, subscribe, subscribeSync, publish, status, getValue, getValues, closeAll, values };
}

module.exports = { createMqttManager };
