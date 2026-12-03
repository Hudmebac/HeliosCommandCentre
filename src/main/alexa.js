'use strict';
/**
 * Alexa mapping helpers.
 *
 * Assigning an Alexa skill to a device records how that device is really
 * controlled. It is a note, not a bridge: Helios never stores an Amazon account
 * and cannot issue voice commands without one.
 */
const { skillById, suggestForDevice } = require('../shared/alexa-skills');

const HONESTY =
  'This mapping is a local note. Alexa skills run in Amazon’s cloud, so Helios cannot control the device through Alexa — the wording, steps and local alternatives are here so you can choose a path that works.';

function assignedSkill(device) {
  const caps = (device && device.capabilities) || {};
  const record = caps.alexaSkill;
  if (!record || !record.id) return null;
  return skillById(record.id) || null;
}

function guideFor(device) {
  const source = device || {};
  const assigned = assignedSkill(source);
  const suggestions = suggestForDevice(source);
  const skill = assigned || suggestions[0] || null;
  return {
    deviceId: source.id || '',
    deviceName: source.name || '',
    deviceType: source.type || '',
    assignedSkillId: assigned ? assigned.id : null,
    assignedAt: (source.capabilities && source.capabilities.alexaSkill && source.capabilities.alexaSkill.assignedAt) || null,
    skill,
    suggestions,
    steps: skill ? skill.setup : [],
    localAlternative: skill ? skill.localAlternative : null,
    honesty: HONESTY,
  };
}

/** Mutates the device record in place; store.update snapshots the result. */
function applySkill(device, skill) {
  if (!device) throw new Error('device is required');
  device.capabilities = device.capabilities && typeof device.capabilities === 'object' ? device.capabilities : {};
  if (!skill) {
    delete device.capabilities.alexaSkill;
    return device;
  }
  device.capabilities.alexaSkill = {
    id: skill.id,
    skill: skill.skill,
    vendor: skill.vendor,
    assignedAt: new Date().toISOString(),
  };
  return device;
}

function echoDevices(devices) {
  return (devices || [])
    .filter((device) => device.type === 'alexa')
    .map((device) => ({
      id: device.id,
      name: device.name,
      host: device.host,
      model: device.model,
      room: device.room,
      localApiPortOpen: Boolean(device.capabilities && device.capabilities.alexaLocalPortOpen),
    }));
}

module.exports = { guideFor, applySkill, assignedSkill, echoDevices, HONESTY };
