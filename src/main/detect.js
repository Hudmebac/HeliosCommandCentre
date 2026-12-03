'use strict';
/**
 * Trial-and-error plugin detection.
 *
 * A device does not have to be told which plugin it needs. Every non-generic
 * plugin is asked to probe the host; the probe is read-only, holds no
 * credentials and is capped at five seconds. The winner is scored by an explicit
 * type match, then by how much identity it managed to read.
 *
 * A probe that merely answered HTTP is not an identification. The camera and
 * NAS adapters happily answer any web port, so a candidate only qualifies when
 * it matched the device type or read a real identity (model, friendly name,
 * manufacturer). Below that floor the caller keeps whatever plugin it had.
 */

const { withTimeout } = require('./plugins/registry');

/* Adapters that are not device identities: they are transports or integrations. */
const GENERIC = new Set(['webapp', 'mqtt', 'ai', 'alexa']);

/* Vendor-specific protocols before generic ones, when scores tie. */
const ORDER = [
  'lgtvnetcast', 'lgwebos', 'sky', 'ezviz', 'cam720', 'tplink', 'tuya', 'halo',
  'androidtv', 'camera', 'router', 'nas', 'homeassistant', 'frigate', 'energy',
];

const PROBE_TIMEOUT_MS = 5000;

/* 10 base + a 5-point capability bonus is 15: what a bare web answer scores. */
const MIN_QUALIFYING_SCORE = 40;

function rank(id) {
  const index = ORDER.indexOf(id);
  return index === -1 ? 99 : index;
}

async function detect(device, registry, ctx) {
  if (!device || !device.id) return { best: null, candidates: [], confident: false, tried: [] };
  const ids = registry
    .ids()
    .filter((id) => !GENERIC.has(id))
    .sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));

  const checks = await Promise.all(
    ids.map(async (id) => {
      const plugin = registry.get(id);
      if (!plugin || typeof plugin.probe !== 'function') return null;
      let result;
      try {
        result = await withTimeout(Promise.resolve().then(() => plugin.probe(device, ctx)), PROBE_TIMEOUT_MS, id + '.probe');
      } catch (error) {
        result = { ok: false, error: error.message };
      }
      if (!result || !result.ok) return null;
      const info = result.info && typeof result.info === 'object' ? result.info : {};
      const typeMatch = Array.isArray(plugin.deviceTypes) && plugin.deviceTypes.includes(device.type);
      const hasIdentity = Boolean(info.model || info.friendlyName || info.manufacturer || info.udn || info.serialNumber);
      let score = 10;
      if (typeMatch) score += 50;
      if (hasIdentity) score += 15;
      if (info.tvEvent) score += 10;
      if (Array.isArray(plugin.capabilities) && plugin.capabilities.length) score += 5;
      if (result.paired) score += 5;
      return {
        pluginId: id,
        pluginName: plugin.name,
        score,
        typeMatch,
        hasIdentity,
        confident: score >= MIN_QUALIFYING_SCORE,
        pairing: plugin.pairing === true || typeof plugin.pair === 'function',
        info,
        limitations: plugin.limitations || [],
      };
    })
  );

  const candidates = checks.filter(Boolean).sort((a, b) => b.score - a.score || rank(a.pluginId) - rank(b.pluginId));
  const qualified = candidates.filter((entry) => entry.confident);
  return {
    best: qualified[0] || null,
    candidates,
    confident: qualified.length > 0,
    tried: ids,
  };
}

module.exports = { detect, GENERIC, ORDER, PROBE_TIMEOUT_MS, MIN_QUALIFYING_SCORE };
