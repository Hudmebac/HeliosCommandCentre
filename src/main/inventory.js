'use strict';
/**
 * Inventory dashboard builder.
 *
 * Plugins are drivers; this module is what turns the driver results into a
 * dashboard Helios owns. It is a pure planner: it reads configured devices and
 * their plugin manifests, then returns a dashboard document with stable widget
 * ids. The caller persists it, so rebuilding updates cards instead of creating
 * duplicates.
 *
 * Cards are deliberately conservative: a control card is only added when the
 * adapter really implements command(); a monitor-only adapter gets a status card
 * and nothing that pretends to switch it.
 */
const COLUMNS = 12;
const CARD_W = 3;
const CARD_H = 7;
const PER_ROW = Math.floor(COLUMNS / CARD_W);

function stableId(device, suffix) {
  return 'inv_' + String(device.id || 'device').replace(/[^a-zA-Z0-9_-]/g, '_') + '_' + suffix;
}

function pluginFor(getPlugin, device) {
  if (!device.pluginId || typeof getPlugin !== 'function') return null;
  try {
    return getPlugin(device.pluginId) || null;
  } catch {
    return null;
  }
}

function canCommand(plugin) {
  return Boolean(
    plugin &&
      typeof plugin.command === 'function' &&
      Array.isArray(plugin.capabilities) &&
      plugin.capabilities.length > 0
  );
}

function plan(devices, getPlugin) {
  const list = (Array.isArray(devices) ? devices : [])
    .filter((device) => device && device.id && device.enabled !== false)
    .slice()
    .sort(
      (a, b) =>
        Number(b.pinned === true) - Number(a.pinned === true) ||
        String(a.name || '').localeCompare(String(b.name || ''))
    );

  const widgets = [];
  list.forEach((device, index) => {
    const x = (index % PER_ROW) * CARD_W;
    const y = Math.floor(index / PER_ROW) * CARD_H;
    const plugin = pluginFor(getPlugin, device);
    const model = String(device.model || '').trim();
    const title = model ? device.name + ' · ' + model : device.name;

    widgets.push({
      id: stableId(device, 'status'),
      kind: 'status',
      title: String(title).slice(0, 120),
      deviceId: device.id,
      x,
      y,
      w: CARD_W,
      h: 3,
      config: { showLatency: true, showPlugin: true },
    });

    if (device.type === 'camera' || device.type === 'cctv') {
      widgets.push({
        id: stableId(device, 'camera'),
        kind: 'camera',
        title: String(device.name + ' snapshot').slice(0, 120),
        deviceId: device.id,
        x,
        y: y + 3,
        w: CARD_W,
        h: 4,
        config: { mode: 'snapshot' },
      });
    } else if (canCommand(plugin)) {
      widgets.push({
        id: stableId(device, 'controls'),
        kind: 'device-control',
        title: String(device.name + ' controls').slice(0, 120),
        deviceId: device.id,
        x,
        y: y + 3,
        w: CARD_W,
        h: 4,
        config: { layout: 'compact', confirmDestructive: true },
      });
    }
  });

  const identified = list.filter((device) => device.pluginId).length;
  return {
    id: 'dash_identified',
    name: 'Identified items',
    icon: '◈',
    description:
      'Built by Helios from ' + list.length + ' device' + (list.length === 1 ? '' : 's') +
      ' on this network (' + identified + ' with an adapter). Rebuild with Auto-detect all; manual edits are replaced.',
    widgets,
  };
}

module.exports = { plan, stableId, canCommand, CARD_W, CARD_H, PER_ROW };
