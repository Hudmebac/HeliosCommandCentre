'use strict';
/**
 * Natural-language commands for the Alexa page.
 *
 * The same interpreter serves both the typed command box and browser speech
 * recognition, so a spoken phrase and a typed phrase behave identically. It
 * understands power, brightness and colour for one device, a local group, or
 * every device, and returns the resolved targets; it never touches the network.
 */
const { groupMembers } = require('./alexa-groups');

const COLOR_NAMES = [
  ['warm white', '#ffdcb8'],
  ['soft white', '#ffe9d1'],
  ['cool white', '#dbe9ff'],
  ['cold white', '#e6f1ff'],
  ['daylight', '#fff6e8'],
  ['light blue', '#7ec8ff'],
  ['light green', '#9dffb0'],
  ['light pink', '#ffb6d5'],
  ['red', '#ff0000'],
  ['crimson', '#dc143c'],
  ['orange', '#ff7a00'],
  ['amber', '#ffbf00'],
  ['yellow', '#ffff00'],
  ['lime', '#bfff00'],
  ['green', '#00c853'],
  ['emerald', '#00c26e'],
  ['teal', '#00c2b8'],
  ['cyan', '#00e5ff'],
  ['blue', '#0040ff'],
  ['navy', '#001f7a'],
  ['purple', '#8000ff'],
  ['violet', '#7f00ff'],
  ['magenta', '#ff00ff'],
  ['pink', '#ff69b4'],
  ['white', '#ffffff'],
];
const COLOR_HEX = new Map(COLOR_NAMES);
const COLOR_PATTERN = COLOR_NAMES.map(([name]) => name.replace(/ /g, '\\s+')).join('|');

const WHITE_PRESETS = [
  ['dim white', { kelvin: 2700, brightness: 30, label: 'dim white' }],
  ['brilliant white', { kelvin: 6500, brightness: 100, label: 'brilliant white' }],
  ['bright white', { kelvin: 6500, brightness: 100, label: 'brilliant white' }],
];
const WHITE_BY_NAME = new Map(WHITE_PRESETS);
const WHITE_PATTERN = WHITE_PRESETS.map(([name]) => name.replace(/ /g, '\\s+')).join('|');

const NUMBER_WORDS = {
  one: '1',
  two: '2',
  three: '3',
  four: '4',
  five: '5',
  six: '6',
  seven: '7',
  eight: '8',
  nine: '9',
  ten: '10',
};

const ALL_TARGETS = new Set([
  'all',
  'all devices',
  'all lights',
  'everything',
  'everywhere',
  'every device',
  'every light',
  'whole house',
  'house',
  'home',
]);

const POWER_VERBS = 'turn|switch|shut|power|set|put';
const NAME_FILLERS = ['lights', 'light', 'lamps', 'lamp', 'devices', 'device', 'room', 'area'];

function normaliseText(value) {
  return String(value || '')
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/[^a-z0-9%\s]/g, ' ')
    .replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten)\b/g, (word) => NUMBER_WORDS[word])
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanTarget(value) {
  return normaliseText(value)
    .replace(/\bplease\b/g, ' ')
    .replace(/\bthe\b/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Spoken aliases: the full name, minus a room/light word, minus a leading "the". */
function nameAliases(name) {
  const base = normaliseText(name);
  const aliases = new Set([base]);
  const words = base.split(' ').filter(Boolean);
  for (const filler of NAME_FILLERS) {
    const index = words.indexOf(filler);
    if (index >= 0 && words.length > 1) {
      aliases.add(words.filter((_, position) => position !== index).join(' '));
    }
  }
  if (words[0] === 'the' && words.length > 1) aliases.add(words.slice(1).join(' '));
  return Array.from(aliases).filter(Boolean);
}

function containsPhrase(haystack, needle) {
  return Boolean(haystack && needle) && ` ${haystack} `.includes(` ${needle} `);
}

function scoreAlias(alias, target) {
  if (!alias || !target) return 0;
  if (alias === target) return 1000 + alias.length;
  if (containsPhrase(target, alias)) return 500 + alias.length;
  if (alias.length >= 4 && containsPhrase(alias, target)) return 300 + target.length;
  return 0;
}

function resolveTarget(targetText, groups, devices) {
  const target = cleanTarget(targetText);
  if (!target) return null;
  if (ALL_TARGETS.has(target)) {
    return { type: 'all', id: 'all', name: 'All devices', record: null };
  }
  const candidates = [];
  for (const group of Array.isArray(groups) ? groups : []) {
    candidates.push({ type: 'group', id: group.id, name: group.name, record: group });
  }
  for (const device of Array.isArray(devices) ? devices : []) {
    candidates.push({ type: 'device', id: device.id, name: device.name, record: device });
  }
  let best = null;
  for (const candidate of candidates) {
    let score = 0;
    for (const alias of nameAliases(candidate.name)) {
      score = Math.max(score, scoreAlias(alias, target));
    }
    if (score > 0 && (!best || score > best.score)) best = Object.assign({}, candidate, { score });
  }
  return best;
}

function parseCommand(text) {
  let cleaned = normaliseText(text).replace(/^(?:hey\s+)?(?:helios|helio|computer)\s+/, '');
  cleaned = cleaned.replace(/^please\s+/, '').replace(/\s+please$/, '');
  if (!cleaned) {
    return { ok: false, error: 'Say or type a command such as “Landing off” or “set Dining blue”.' };
  }

  let match;
  const brightnessForms = [
    /^(?:set|change|make|put)\s+(.+?)\s+(?:to\s+)?(?:the\s+)?brightness(?:\s+level)?\s+(?:to\s+)?(\d{1,3})\s*(?:%|percent)?$/,
    /^(?:set|change|make|put)\s+(.+?)\s+to\s+(?:a\s+)?(?:brightness\s+of\s+)?(\d{1,3})\s*(?:%|percent)$/,
    /^(?:dim|brighten)\s+(.+?)\s+(?:to\s+)?(\d{1,3})\s*(?:%|percent)?$/,
    /^(.+?)\s+(?:brightness|dim|dim level)\s+(?:to\s+)?(\d{1,3})\s*(?:%|percent)?$/,
    /^(.+?)\s+(?:to\s+)?(\d{1,3})\s*(?:%|percent)$/,
  ];
  for (const form of brightnessForms) {
    match = form.exec(cleaned);
    if (!match) continue;
    const value = Number(match[2]);
    if (!Number.isFinite(value) || value < 1 || value > 100) {
      return { ok: false, error: 'Brightness must be between 1 and 100.' };
    }
    return { ok: true, action: 'setBrightness', value, valueLabel: `${value}%`, targetText: match[1] };
  }

  const whiteForms = [
    new RegExp(`^(?:set|change|make|turn|put)\\s+(.+?)\\s+(?:to\\s+|into\\s+)?(?:the\\s+)?(${WHITE_PATTERN})(?:\\s+light)?$`),
    new RegExp(`^(.+?)\\s+(?:to\\s+)?(${WHITE_PATTERN})(?:\\s+light)?$`),
  ];
  for (const form of whiteForms) {
    match = form.exec(cleaned);
    if (!match) continue;
    const name = match[2].replace(/\s+/g, ' ');
    const preset = WHITE_BY_NAME.get(name);
    return {
      ok: true,
      action: 'setColorTemperature',
      value: preset,
      valueLabel: preset.label,
      targetText: match[1],
    };
  }

  const colourForms = [
    new RegExp(`^(?:set|change|make|turn|put)\\s+(.+?)\\s+(?:to\\s+|into\\s+)?(?:the\\s+)?(?:colou?r\\s+)?(${COLOR_PATTERN})(?:\\s+colou?r)?$`),
    new RegExp(`^(.+?)\\s+(?:colou?r\\s+)?(${COLOR_PATTERN})(?:\\s+colou?r)?$`),
  ];
  for (const form of colourForms) {
    match = form.exec(cleaned);
    if (!match) continue;
    const colourName = match[2].replace(/\s+/g, ' ');
    return { ok: true, action: 'setColor', value: COLOR_HEX.get(colourName), valueLabel: colourName, targetText: match[1] };
  }

  const powerForms = [
    new RegExp(`^(?:${POWER_VERBS})\\s+(.+?)\\s+(?:to\\s+)?(on|off)$`),
    /^(?:turn|switch|shut|power)\s+(on|off)\s+(.+)$/,
    /^(.+?)\s+(?:to\s+)?(on|off)$/,
  ];
  for (const form of powerForms) {
    match = form.exec(cleaned);
    if (!match) continue;
    const reversed = form === powerForms[1];
    const state = reversed ? match[1] : match[2];
    const targetText = reversed ? match[2] : match[1];
    return {
      ok: true,
      action: state === 'on' ? 'turnOn' : 'turnOff',
      value: undefined,
      valueLabel: state,
      targetText,
    };
  }

  return {
    ok: false,
    error: 'I did not understand that. Try “Landing off”, “Dining on”, “set Landing blue”, “dim Dining to 30” or “all off”.',
  };
}

const CAPABILITY = {
  turnOn: 'supportsPower',
  turnOff: 'supportsPower',
  setBrightness: 'supportsBrightness',
  setColor: 'supportsColor',
  setColorTemperature: 'supportsColorTemperature',
};

const CAPABILITY_LABEL = {
  turnOn: 'power',
  turnOff: 'power',
  setBrightness: 'brightness',
  setColor: 'colour',
  setColorTemperature: 'white',
};

function supportsAction(device, action) {
  if (!device) return false;
  if (action === 'setColorTemperature') {
    return Boolean(device.supportsColorTemperature || device.supportsColor);
  }
  const key = CAPABILITY[action];
  return Boolean(key && device[key]);
}

/**
 * Parse a phrase, resolve its target against the current groups and devices,
 * and return only the devices that advertise the needed capability.
 */
function interpretCommand(text, groups, devices) {
  const parsed = parseCommand(text);
  if (!parsed.ok) return parsed;

  const resolved = resolveTarget(parsed.targetText, groups, devices);
  if (!resolved) {
    return { ok: false, error: `No Alexa device or group called “${cleanTarget(parsed.targetText)}” is in the current sync.` };
  }

  let members;
  if (resolved.type === 'all') members = (Array.isArray(devices) ? devices : []).slice();
  else if (resolved.type === 'group') members = groupMembers(resolved.record, devices);
  else members = [resolved.record];

  const eligible = members.filter((device) => supportsAction(device, parsed.action));
  if (!eligible.length) {
    const where =
      resolved.type === 'group'
        ? `the group “${resolved.record.name}”`
        : resolved.type === 'all'
          ? 'the synced Alexa devices'
          : `“${resolved.record.name}”`;
    return { ok: false, error: `None of ${where} advertises ${CAPABILITY_LABEL[parsed.action]} control.` };
  }

  return {
    ok: true,
    action: parsed.action,
    value: parsed.value,
    valueLabel: parsed.valueLabel,
    targetType: resolved.type,
    targetId: resolved.id,
    targetName: resolved.name,
    devices: eligible,
    skipped: members.filter((device) => device && !supportsAction(device, parsed.action)).map((device) => device.name),
  };
}

const SPEECH_COLOURS = [
  'red',
  'blue',
  'green',
  'white',
  'warm white',
  'cool white',
  'orange',
  'purple',
  'pink',
  'yellow',
  'teal',
  'magenta',
];
const SPEECH_LEVELS = [10, 25, 50, 75, 100];
const SPEECH_WHITES = ['dim white', 'brilliant white'];

/**
 * Build the phrase grammar used by the local Windows recogniser. It lists the
 * exact names and actions in this household, which is far more accurate than
 * free dictation for short commands.
 */
function speechPhrases(groups, devices) {
  const phrases = new Set([
    'all on',
    'all off',
    'turn all on',
    'turn all off',
    'everything on',
    'everything off',
    'turn everything on',
    'turn everything off',
    'whole house on',
    'whole house off',
  ]);
  const targets = [];
  const seen = new Set();
  const addTarget = (name, flags) => {
    const label = String(name || '').trim();
    const key = label.toLowerCase();
    if (!label || seen.has(key)) return;
    seen.add(key);
    targets.push(Object.assign({ name: label }, flags || {}));
  };
  const all = Array.isArray(devices) ? devices : [];
  for (const group of Array.isArray(groups) ? groups : []) {
    if (!group || !group.name) continue;
    const members = groupMembers(group, all);
    addTarget(group.name, {
      supportsPower: members.some((device) => device.supportsPower),
      supportsBrightness: members.some((device) => device.supportsBrightness),
      supportsColor: members.some((device) => device.supportsColor),
      supportsColorTemperature: members.some((device) => device.supportsColorTemperature),
    });
  }
  for (const device of all) {
    if (!device || !device.name) continue;
    addTarget(device.name, {
      supportsPower: Boolean(device.supportsPower),
      supportsBrightness: Boolean(device.supportsBrightness),
      supportsColor: Boolean(device.supportsColor),
      supportsColorTemperature: Boolean(device.supportsColorTemperature),
    });
  }
  for (const target of targets) {
    const name = target.name;
    if (target.supportsPower) {
      for (const verb of ['', 'turn ', 'switch ']) {
        phrases.add(`${verb}${name} on`);
        phrases.add(`${verb}${name} off`);
      }
      phrases.add(`turn on ${name}`);
      phrases.add(`turn off ${name}`);
    }
    if (target.supportsColor) {
      for (const colour of SPEECH_COLOURS) {
        phrases.add(`set ${name} ${colour}`);
        phrases.add(`set ${name} to ${colour}`);
        phrases.add(`make ${name} ${colour}`);
        phrases.add(`${name} ${colour}`);
      }
    }
    if (target.supportsColor || target.supportsColorTemperature) {
      for (const white of SPEECH_WHITES) {
        phrases.add(`set ${name} ${white}`);
        phrases.add(`set ${name} to ${white}`);
        phrases.add(`make ${name} ${white}`);
        phrases.add(`${name} ${white}`);
      }
    }
    if (target.supportsBrightness) {
      for (const level of SPEECH_LEVELS) {
        phrases.add(`set ${name} brightness to ${level}`);
        phrases.add(`set ${name} brightness ${level}`);
        phrases.add(`dim ${name} to ${level}`);
        phrases.add(`${name} ${level} percent`);
      }
    }
  }
  return Array.from(phrases).slice(0, 2400);
}

module.exports = {
  COLOR_NAMES,
  ALL_TARGETS,
  normaliseText,
  cleanTarget,
  nameAliases,
  resolveTarget,
  parseCommand,
  interpretCommand,
  speechPhrases,
};
