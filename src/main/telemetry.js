'use strict';
/**
 * Telemetry poller: keeps device status warm, keeps a bounded history for graph
 * widgets, and pushes deltas to the renderer. Polling happens in the main
 * process so dashboards stay responsive when a device is slow.
 */
const MAX_HISTORY = 240;

function createTelemetry(deps) {
  const { store, registry, makeContext, emit } = deps;
  const emitFn = emit || (() => {});
  const deviceState = new Map();
  const history = new Map();
  const alerts = [];
  let timer = null;
  let running = false;
  let intervalMs = 15000;
  let generation = 0;
  let lastRunAt = 0;
  let lastDurationMs = 0;
  let consecutiveFailures = 0;

  function pushAlert(entry) {
    alerts.unshift(Object.assign({ ts: new Date().toISOString(), id: `al-${Date.now()}-${Math.random().toString(36).slice(2, 6)}` }, entry));
    if (alerts.length > 200) alerts.length = 200;
  }

  function recordHistory(deviceId, metrics) {
    if (!metrics || typeof metrics !== 'object') return;
    let bucket = history.get(deviceId);
    if (!bucket) {
      bucket = new Map();
      history.set(deviceId, bucket);
    }
    for (const [metric, raw] of Object.entries(metrics)) {
      const value = Number(raw);
      if (!Number.isFinite(value)) continue;
      const series = bucket.get(metric) || [];
      const now = Date.now();
      if (series.length && now - series[series.length - 1].t < 1000) {
        series[series.length - 1].v = value;
      } else {
        series.push({ t: now, v: value });
      }
      while (series.length > MAX_HISTORY) series.shift();
      bucket.set(metric, series);
    }
  }

  async function pollDevice(device) {
    const started = Date.now();
    const ctx = makeContext(device);
    const result = await registry.status(device, ctx);
    const previous = deviceState.get(device.id);
    const entry = {
      deviceId: device.id,
      ok: Boolean(result && result.ok),
      reachable: Boolean(result && (result.reachable === undefined ? result.ok : result.reachable)),
      needsSetup: Boolean(result && result.needsSetup),
      setupHint: (result && result.setupHint) || '',
      state: (result && result.state) || {},
      metrics: (result && result.metrics) || {},
      detail: (result && result.detail) || null,
      alerts: Array.isArray(result && result.alerts) ? result.alerts : [],
      error: (result && result.error) || null,
      latencyMs: result && Number.isFinite(result.latencyMs) ? result.latencyMs : null,
      checkedAt: new Date().toISOString(),
      durationMs: Date.now() - started,
    };
    deviceState.set(device.id, entry);
    recordHistory(device.id, entry.metrics);

    if (previous && previous.ok !== entry.ok) {
      pushAlert({
        severity: entry.ok ? 'info' : 'warning',
        deviceId: device.id,
        deviceName: device.name,
        message: entry.ok ? `${device.name} recovered` : `${device.name} stopped responding`,
      });
      emitFn('helios:alert', alerts[0]);
    }
    for (const alert of entry.alerts.slice(0, 2)) {
      if (alert.severity && alert.severity !== 'info') {
        pushAlert(Object.assign({ deviceId: device.id, deviceName: device.name }, alert));
      }
    }
    return entry;
  }

  async function runOnce(options) {
    if (running) return { skipped: true };
    running = true;
    const token = generation;
    const started = Date.now();
    try {
      const devices = store.get().devices.filter((device) => device.enabled !== false && device.pluginId);
      const queue = devices.slice();
      const workers = new Array(Math.min(4, queue.length || 1)).fill(0).map(async () => {
        while (queue.length && token === generation) {
          const device = queue.shift();
          if (options && options.deviceId && device.id !== options.deviceId) continue;
          const entry = await pollDevice(device);
          emitFn('helios:telemetry', { device: entry, at: Date.now() });
        }
      });
      await Promise.all(workers);
      lastRunAt = Date.now();
      lastDurationMs = lastRunAt - started;
      consecutiveFailures = devices.length && devices.every((device) => {
        const entry = deviceState.get(device.id);
        return entry && !entry.ok;
      }) ? consecutiveFailures + 1 : 0;
      emitFn('helios:telemetry:summary', summary());
      return { devices: devices.length, durationMs: lastDurationMs };
    } finally {
      running = false;
    }
  }

  function start(customInterval) {
    stop();
    if (customInterval) intervalMs = customInterval;
    const tick = async () => {
      await runOnce();
      timer = setTimeout(tick, intervalMs);
    };
    timer = setTimeout(tick, 500);
  }

  function stop() {
    generation += 1;
    if (timer) clearTimeout(timer);
    timer = null;
    running = false;
  }

  function setIntervalMs(value) {
    const next = Math.max(2000, Number(value) || 15000);
    intervalMs = next;
    if (timer) start(next);
    return intervalMs;
  }

  function snapshot() {
    const devices = {};
    for (const [id, entry] of deviceState) devices[id] = entry;
    return { devices, alerts: alerts.slice(0, 60), summary: summary(), history: historySnapshot() };
  }

  function summary() {
    const entries = [...deviceState.values()];
    return {
      total: store.get().devices.length,
      reporting: entries.length,
      online: entries.filter((entry) => entry.ok).length,
      needsSetup: entries.filter((entry) => !entry.ok && entry.reachable).length,
      offline: entries.filter((entry) => !entry.ok && !entry.reachable && entry.checkedAt).length,
      lastRunAt: lastRunAt ? new Date(lastRunAt).toISOString() : null,
      lastDurationMs,
      intervalMs,
      consecutiveFailures,
    };
  }

  function historySnapshot(deviceId, metric, limit) {
    const out = {};
    const add = (bucket, id) => {
      for (const [key, series] of bucket) {
        out[`${id}:${key}`] = limit ? series.slice(-limit) : series;
      }
    };
    if (deviceId) {
      const bucket = history.get(deviceId);
      if (bucket) add(bucket, deviceId);
    } else {
      for (const [id, bucket] of history) add(bucket, id);
    }
    if (metric) {
      const filtered = {};
      for (const [key, series] of Object.entries(out)) if (key.endsWith(`:${metric}`)) filtered[key] = series;
      return filtered;
    }
    return out;
  }

  function getDevice(deviceId) {
    return deviceState.get(deviceId) || null;
  }

  return {
    start,
    stop,
    runOnce,
    setIntervalMs,
    snapshot,
    summary,
    historySnapshot,
    getDevice,
    pushAlert,
    get alerts() {
      return alerts;
    },
  };
}

module.exports = { createTelemetry, MAX_HISTORY };
