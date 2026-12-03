'use strict';
/** Frigate NVR plugin: version, detection stats and latest camera snapshots. */
const util = require('./util');

const capabilities = [
  { id: 'check', label: 'Health check', destructive: false },
  { id: 'open-web', label: 'Open Frigate', destructive: false, gui: true },
];

async function getJson(device, ctx, path) {
  return ctx.http.getJson(util.deviceUrl(device, path), {
    timeoutMs: 6000,
    allowSelfSigned: true,
    auth: util.authFor(device, ctx, 'basic') || undefined,
  });
}

async function probe(device, ctx) {
  const [version, config] = await Promise.all([getJson(device, ctx, '/api/version'), getJson(device, ctx, '/api/config')]);
  const reachable = version.status > 0;
  return {
    ok: version.ok,
    reachable,
    supported: reachable,
    error: version.ok ? null : version.error || `HTTP ${version.status}`,
    info: {
      version: version.json && version.json.version ? version.json.version : '',
      cameras: config.json && config.json.cameras ? Object.keys(config.json.cameras) : [],
    },
    capabilities,
    limitations: ['Recording control unsupported', 'Only snapshots and statistics are read'],
  };
}

async function status(device, ctx) {
  const stats = await getJson(device, ctx, '/api/stats');
  if (!stats.ok || !stats.json) {
    return {
      ok: false,
      reachable: stats.status > 0,
      error: stats.error || 'Frigate stats unavailable',
      alerts: [{ severity: 'warning', message: stats.error || 'Frigate unreachable' }],
    };
  }
  const cameras = stats.json.cameras || {};
  const names = Object.keys(cameras);
  const totalFps = names.reduce((sum, name) => sum + Number((cameras[name].camera_fps || 0)), 0);
  const detectionFps = names.reduce((sum, name) => sum + Number((cameras[name].detection_fps || 0)), 0);
  const storageFree = stats.json.service && stats.json.service.storage ? stats.json.service.storage['/media/frigate'] : null;
  return {
    ok: true,
    reachable: true,
    state: {
      cameras: names.length,
      cameraNames: names,
      cameraFps: Math.round(totalFps * 10) / 10,
      detectionFps: Math.round(detectionFps * 10) / 10,
      storageFreeGb: storageFree && typeof storageFree.free === 'number' ? Math.round((storageFree.free / 1024 ** 3) * 10) / 10 : null,
    },
    metrics: { cameras: names.length, detectionFps: Math.round(detectionFps * 10) / 10 },
    alerts: names.length === 0 ? [{ severity: 'warning', message: 'No cameras reported by Frigate' }] : [],
  };
}

async function command(device, ctx, commandId, args) {
  if (commandId === 'check') return Object.assign({ ok: true }, await status(device, ctx));
  if (commandId === 'open-web') return { ok: true, action: 'open-web', url: util.deviceUrl(device, '/') };
  if (commandId === 'snapshot') {
    const camera = (args && args.camera) || (device.capabilities && device.capabilities.camera);
    if (!camera) return { ok: false, error: 'camera name required' };
    const result = await ctx.http.snapshot(util.deviceUrl(device, `/api/${encodeURIComponent(camera)}/latest.jpg?h=720`), {
      timeoutMs: 8000,
      allowSelfSigned: true,
      auth: util.authFor(device, ctx, 'basic') || undefined,
    });
    return result.ok ? { ok: true, dataUrl: result.dataUrl } : { ok: false, error: result.error };
  }
  return { ok: false, error: `unsupported command: ${commandId}` };
}

module.exports = {
  id: 'frigate',
  name: 'Frigate NVR',
  version: '1.0.0',
  description: 'Frigate camera statistics and latest snapshots.',
  deviceTypes: ['frigate', 'cctv'],
  capabilities: capabilities.concat([{ id: 'snapshot', label: 'Camera snapshot', destructive: false, args: [{ key: 'camera', label: 'Camera', type: 'text', required: true }] }]),
  permissions: ['network.local'],
  probe,
  status,
  command,
};
