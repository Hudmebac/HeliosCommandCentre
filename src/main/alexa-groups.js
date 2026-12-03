'use strict';
/**
 * Local Alexa groups.
 *
 * A group is only a Helios-side name for a list of endpoints that already exist
 * in the Amazon account. Nothing is written back to Alexa: a group command is
 * fanned out to each member's own endpoint. Keeping the model here (rather than
 * in the renderer) means the voice parser, the dashboard and the Alexa page all
 * resolve the same names and members.
 */

function cleanName(value) {
  return String(value || '').trim().replace(/\s+/g, ' ').slice(0, 60);
}

function cleanIds(value) {
  const list = Array.isArray(value) ? value : String(value || '').split(/[\s,;]+/);
  return Array.from(
    new Set(
      list
        .map((entry) => String(entry || '').trim())
        .filter(Boolean)
    )
  );
}

/** Drop damaged records instead of failing the whole account status. */
function sanitiseGroups(raw) {
  const seenIds = new Set();
  const seenNames = new Set();
  const groups = [];
  for (const entry of Array.isArray(raw) ? raw : []) {
    if (!entry || typeof entry !== 'object') continue;
    const id = String(entry.id || '').trim();
    const name = cleanName(entry.name);
    const deviceIds = cleanIds(entry.deviceIds);
    if (!id || !name || !deviceIds.length) continue;
    if (seenIds.has(id) || seenNames.has(name.toLowerCase())) continue;
    seenIds.add(id);
    seenNames.add(name.toLowerCase());
    groups.push({
      id,
      name,
      deviceIds,
      createdAt: String(entry.createdAt || ''),
      updatedAt: String(entry.updatedAt || ''),
    });
  }
  return groups;
}

function newGroupId() {
  return `group-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`;
}

/**
 * Validate a group edit and return the new list. Device IDs are canonicalised
 * to the synced device's own id so a group survives endpoint-id changes.
 */
function buildGroup(groups, input, devices) {
  const source = input || {};
  const name = cleanName(source.name);
  if (!name) throw new Error('Give the group a name, for example “Landing”.');
  const deviceIds = cleanIds(source.deviceIds);
  if (deviceIds.length < 2) throw new Error('Select at least two Alexa devices to link into a group.');
  const list = Array.isArray(devices) ? devices : [];
  if (!list.length) throw new Error('Sync the Alexa account before linking devices.');

  const known = new Map();
  for (const device of list) {
    for (const key of [device.id, device.endpointId, device.entityId]) {
      if (key) known.set(String(key), device);
    }
  }
  const missing = deviceIds.filter((id) => !known.has(id));
  if (missing.length) {
    throw new Error('One or more linked devices are not in the current Alexa sync. Press Sync devices and try again.');
  }

  const id = String(source.id || '').trim() || newGroupId();
  if (groups.some((group) => group.id !== id && group.name.toLowerCase() === name.toLowerCase())) {
    throw new Error(`A group called “${name}” already exists.`);
  }
  const existing = groups.find((group) => group.id === id) || null;
  const now = new Date().toISOString();
  const record = {
    id,
    name,
    deviceIds: Array.from(new Set(deviceIds.map((key) => String(known.get(key).id)))),
    createdAt: existing ? existing.createdAt || now : now,
    updatedAt: now,
  };
  const next = existing
    ? groups.map((group) => (group.id === id ? record : group))
    : groups.concat([record]);
  return { group: record, groups: next };
}

function removeGroup(groups, groupId) {
  const id = String(groupId || '').trim();
  return (Array.isArray(groups) ? groups : []).filter((group) => group.id !== id);
}

/** Look a group up by id first, then by its spoken name. */
function findGroup(groups, key) {
  const value = String(key || '').trim();
  if (!value) return null;
  const lower = value.toLowerCase();
  return (
    (Array.isArray(groups) ? groups : []).find((group) => group.id === value) ||
    (Array.isArray(groups) ? groups : []).find((group) => group.name.toLowerCase() === lower) ||
    null
  );
}

/** Resolve stored IDs against the current sync by any of the endpoint aliases. */
function groupMembers(group, devices) {
  const ids = new Set(cleanIds(group && group.deviceIds));
  return (Array.isArray(devices) ? devices : []).filter((device) =>
    [device.id, device.endpointId, device.entityId].some((key) => key && ids.has(String(key)))
  );
}

/**
 * Summarise a group from its members' last known state. Power is ON only when
 * every readable member is ON, OFF only when every readable member is OFF, and
 * MIXED otherwise. Unknown means no member reported a power state.
 */
function groupState(group, devices) {
  const members = groupMembers(group, devices);
  const missing = Math.max(0, cleanIds(group && group.deviceIds).length - members.length);
  const powers = members.map((device) => String(device.power || '').toUpperCase()).filter(Boolean);
  let power = 'UNKNOWN';
  if (powers.length) {
    if (powers.every((value) => value === 'ON')) power = 'ON';
    else if (powers.every((value) => value === 'OFF')) power = 'OFF';
    else power = 'MIXED';
  }
  const brightnessValues = members
    .map((device) => device.brightness)
    .filter((value) => value !== null && value !== undefined && Number.isFinite(Number(value)))
    .map(Number);
  const temperatureValues = members
    .map((device) => device.colorTemperature)
    .filter((value) => value !== null && value !== undefined && Number.isFinite(Number(value)))
    .map(Number);
  return {
    members,
    missing,
    power,
    brightness: brightnessValues.length
      ? Math.round(brightnessValues.reduce((total, value) => total + value, 0) / brightnessValues.length)
      : null,
    color: (members.find((device) => device.color) || {}).color || null,
    colorTemperature: temperatureValues.length
      ? Math.round(temperatureValues.reduce((total, value) => total + value, 0) / temperatureValues.length)
      : null,
    supportsPower: members.some((device) => device.supportsPower),
    supportsBrightness: members.some((device) => device.supportsBrightness),
    supportsColor: members.some((device) => device.supportsColor),
    supportsColorTemperature: members.some((device) => device.supportsColorTemperature),
  };
}

module.exports = {
  cleanIds,
  cleanName,
  sanitiseGroups,
  buildGroup,
  removeGroup,
  findGroup,
  groupMembers,
  groupState,
};
