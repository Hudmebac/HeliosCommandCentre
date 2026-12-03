'use strict';
/**
 * Alexa skill catalogue.
 *
 * Many household devices are only reachable through a vendor cloud and an Alexa
 * skill. Helios cannot speak to Amazon's cloud without an account, so instead of
 * pretending to control those devices it records the mapping: which skill owns
 * the device, the exact setup steps, and whether a local protocol exists that
 * Helios could use instead.
 *
 * Every entry is static data. Nothing here contacts Amazon, and assigning a
 * skill to a device is a local note, not a control path.
 */

const CATEGORIES = [
  { id: 'lighting', label: 'Lighting' },
  { id: 'plugs', label: 'Plugs & switches' },
  { id: 'climate', label: 'Heating & cooling' },
  { id: 'security', label: 'Security & cameras' },
  { id: 'media', label: 'TV & audio' },
  { id: 'cleaning', label: 'Cleaning' },
  { id: 'hubs', label: 'Hubs & platforms' },
];

const LOCAL_KINDS = ['local-rest', 'local-protocol', 'local-upnp', 'cloud-only', 'unknown'];

const SETUP_ACCOUNT =
  'In the Alexa app: Skills & Games → search for the skill → Enable to Use, then link the vendor account.';
const SETUP_DISCOVER =
  'Say “Alexa, discover devices” (or tap Discover Devices) so the skill imports the vendor’s device list.';
const SETUP_RENAME =
  'Give every imported device a name you will actually say, and a room, so routines stay unambiguous.';

const SKILLS = [
  {
    id: 'philips-hue',
    vendor: 'Signify',
    name: 'Philips Hue',
    skill: 'Philips Hue',
    categories: ['lighting'],
    deviceTypes: ['light'],
    keywords: ['hue', 'philips', 'signify'],
    summary: 'Lights, groups and scenes through the Hue bridge; Alexa can also trigger Hue scenes directly.',
    setup: [SETUP_ACCOUNT, 'Press the bridge button when the skill asks for pairing.', SETUP_DISCOVER, SETUP_RENAME],
    localAlternative: {
      available: true,
      kind: 'local-rest',
      detail: 'The bridge exposes a local REST API; Helios can read it with an HTTP data source and a JSON-path widget without any Amazon account.',
    },
  },
  {
    id: 'tplink-kasa',
    vendor: 'TP-Link',
    name: 'Kasa Smart',
    skill: 'Kasa Smart',
    categories: ['lighting', 'plugs'],
    deviceTypes: ['light', 'plug'],
    keywords: ['kasa', 'tplink', 'tp-link', 'hs100', 'hs110', 'kl120'],
    summary: 'Kasa plugs, bulbs and strips, including energy monitoring on the HS110/KP115 models.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME, 'For energy plugs, enable the skill’s usage reporting if prompted.'],
    localAlternative: {
      available: true,
      kind: 'local-protocol',
      detail: 'Kasa devices answer on TCP 9999 with a documented JSON protocol; no Helios plugin yet, but they are not cloud-dependent.',
    },
  },
  {
    id: 'tplink-tapo',
    vendor: 'TP-Link',
    name: 'Tapo',
    skill: 'Tapo Smart',
    categories: ['lighting', 'plugs', 'security'],
    deviceTypes: ['tapo_light', 'tapo_plug', 'light', 'plug', 'camera'],
    keywords: ['tapo', 'c200', 'c210', 'p100', 'p110', 'l530'],
    summary: 'Tapo bulbs and plugs can use local KLAP control; Tapo cameras mostly depend on the cloud and their own stream credentials.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME, 'Camera streams need the Tapo app for the local stream password.'],
    localAlternative: {
      available: true,
      kind: 'local-protocol',
      detail: 'Tapo bulbs and plugs support the local KLAP handshake on the device HTTP port with the TP-Link account email and password. Tapo cameras use a different API and are not controlled by this adapter.',
    },
  },
  {
    id: 'meross',
    vendor: 'Meross',
    name: 'Meross',
    skill: 'Meross',
    categories: ['plugs', 'lighting'],
    deviceTypes: ['plug', 'light'],
    keywords: ['meross', 'mss110', 'msg100'],
    summary: 'Meross plugs, switches and garage doors; almost entirely cloud-controlled.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME],
    localAlternative: {
      available: false,
      kind: 'cloud-only',
      detail: 'Meross devices use a proprietary cloud MQTT channel; Helios has no supported local path.',
    },
  },
  {
    id: 'shelly',
    vendor: 'Allterco',
    name: 'Shelly',
    skill: 'Shelly Smart Home',
    categories: ['plugs', 'lighting', 'climate'],
    deviceTypes: ['plug', 'light', 'generic'],
    keywords: ['shelly', 'shelly1', 'shelly2', 'shellyplug', 'shellytrv'],
    summary: 'Shelly relays, plugs, TRVs and sensors, with a genuinely local HTTP and MQTT API.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME],
    localAlternative: {
      available: true,
      kind: 'local-rest',
      detail: 'Every Shelly exposes local HTTP endpoints and MQTT; add it as a web device or MQTT datasource and skip Alexa entirely.',
    },
  },
  {
    id: 'wemo',
    vendor: 'Belkin',
    name: 'Wemo',
    skill: 'Wemo',
    categories: ['plugs', 'lighting'],
    deviceTypes: ['plug', 'light'],
    keywords: ['wemo', 'belkin', 'f7c027'],
    summary: 'Wemo plugs, switches and dimmers, controlled over local UPnP/SOAP as well as the cloud.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME],
    localAlternative: {
      available: true,
      kind: 'local-upnp',
      detail: 'Wemo answers SSDP and a local SOAP control URL; Helios discovery already sees them via UPnP.',
    },
  },
  {
    id: 'lifx',
    vendor: 'LIFX',
    name: 'LIFX',
    skill: 'LIFX',
    categories: ['lighting'],
    deviceTypes: ['light'],
    keywords: ['lifx'],
    summary: 'Wi-Fi bulbs with a local UDP control protocol and cloud fallback.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME],
    localAlternative: {
      available: true,
      kind: 'local-protocol',
      detail: 'LIFX speaks a local binary protocol on UDP 56700; no Helios plugin yet, but control never has to leave the LAN.',
    },
  },
  {
    id: 'nanoleaf',
    vendor: 'Nanoleaf',
    name: 'Nanoleaf',
    skill: 'Nanoleaf',
    categories: ['lighting'],
    deviceTypes: ['light'],
    keywords: ['nanoleaf', 'shapes', 'canvas', 'light panels'],
    summary: 'Light panels and strips with a local HTTP API after pairing.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME],
    localAlternative: {
      available: true,
      kind: 'local-rest',
      detail: 'The controller exposes a local HTTP API once you hold the device token; usable with an HTTP widget.',
    },
  },
  {
    id: 'govee',
    vendor: 'Govee',
    name: 'Govee',
    skill: 'Govee Home',
    categories: ['lighting'],
    deviceTypes: ['light'],
    keywords: ['govee', 'h6159', 'h6199'],
    summary: 'Govee strips and lamps; LAN control exists on a few models, the rest is cloud.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME],
    localAlternative: {
      available: false,
      kind: 'cloud-only',
      detail: 'Only selected Govee models expose a LAN API; Helios cannot assume it on an arbitrary model.',
    },
  },
  {
    id: 'tuya-smart-life',
    vendor: 'Tuya',
    name: 'Smart Life',
    skill: 'Smart Life',
    categories: ['plugs', 'lighting', 'climate'],
    deviceTypes: ['plug', 'light', 'thermostat', 'generic'],
    keywords: ['tuya', 'smart life', 'smartlife', 'gosund', 'teckin'],
    summary: 'The white-label platform behind many budget plugs, bulbs and sensors.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME, 'Devices that never appear usually need the vendor’s own skill instead.'],
    localAlternative: {
      available: true,
      kind: 'local-protocol',
      detail: 'Helios controls Tuya and Smart Life bulbs and plugs directly over TCP 6668 using the device ID and 16-character local key (protocols 3.1-3.4). An Alexa sync is cloud-to-cloud: it neither supplies the local key nor opens a local control port.',
    },
  },
  {
    id: 'ring',
    vendor: 'Ring',
    name: 'Ring',
    skill: 'Ring',
    categories: ['security'],
    deviceTypes: ['camera', 'generic'],
    keywords: ['ring', 'doorbell', 'stick up cam', 'floodlight'],
    summary: 'Doorbells and cameras; live view stays inside the Ring app and cloud.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME, 'Enable Motion Announcements in the skill settings if you want spoken alerts.'],
    localAlternative: {
      available: false,
      kind: 'cloud-only',
      detail: 'Ring has no public local streaming API; Helios can only show its status if you add it as a monitored host.',
    },
  },
  {
    id: 'blink',
    vendor: 'Amazon',
    name: 'Blink',
    skill: 'Blink',
    categories: ['security'],
    deviceTypes: ['camera'],
    keywords: ['blink', 'xt2', 'outdoor cam'],
    summary: 'Amazon-owned battery cameras and the Sync Module.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME],
    localAlternative: {
      available: false,
      kind: 'cloud-only',
      detail: 'Blink clips and live view are cloud-only.',
    },
  },
  {
    id: 'arlo',
    vendor: 'Arlo',
    name: 'Arlo',
    skill: 'Arlo',
    categories: ['security'],
    deviceTypes: ['camera'],
    keywords: ['arlo', 'pro 4', 'ultra', 'essential'],
    summary: 'Arlo cameras and the SmartHub; cloud recordings and live view.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME],
    localAlternative: {
      available: false,
      kind: 'cloud-only',
      detail: 'Arlo requires the cloud service; local RTSP is not exposed by the consumer range.',
    },
  },
  {
    id: 'eufy-security',
    vendor: 'Eufy',
    name: 'Eufy Security',
    skill: 'Eufy Security',
    categories: ['security'],
    deviceTypes: ['camera', 'generic'],
    keywords: ['eufy', 'homebase', 'solo cam', 'indoor cam'],
    summary: 'Eufy cameras and the HomeBase, which can serve local RTSP streams on some models.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME],
    localAlternative: {
      available: true,
      kind: 'local-protocol',
      detail: 'HomeBase models can expose RTSP locally (usually port 554); check the camera’s storage settings for the stream URL.',
    },
  },
  {
    id: 'roborock',
    vendor: 'Roborock',
    name: 'Roborock',
    skill: 'Roborock',
    categories: ['cleaning'],
    deviceTypes: ['generic'],
    keywords: ['roborock', 's7', 'q7', 's8', 'vacuum'],
    summary: 'Robot vacuums; routines and room cleaning through Alexa.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, 'Say “Alexa, ask Roborock to clean the kitchen” after room names are set in the Roborock app.'],
    localAlternative: {
      available: false,
      kind: 'cloud-only',
      detail: 'Local control needs a per-device token extracted from the app; Helios does not scrape vendor apps.',
    },
  },
  {
    id: 'irobot',
    vendor: 'iRobot',
    name: 'iRobot Home',
    skill: 'iRobot Home',
    categories: ['cleaning'],
    deviceTypes: ['generic'],
    keywords: ['irobot', 'roomba', 'braava'],
    summary: 'Roomba and Braava cleaning commands.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, 'Map the robot in the iRobot app first so “clean” has a floor plan.'],
    localAlternative: {
      available: false,
      kind: 'cloud-only',
      detail: 'iRobot has no public local API.',
    },
  },
  {
    id: 'nest-thermostat',
    vendor: 'Google',
    name: 'Google Nest',
    skill: 'Google Nest',
    categories: ['climate'],
    deviceTypes: ['thermostat'],
    keywords: ['nest', 'thermostat', 'learning thermostat'],
    summary: 'Nest thermostats and temperature control through Alexa.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME, 'Alexa reports the current temperature as a sensor entity.'],
    localAlternative: {
      available: false,
      kind: 'cloud-only',
      detail: 'Nest moved to the Google Device Access cloud API; there is no local control endpoint.',
    },
  },
  {
    id: 'tado',
    vendor: 'tado°',
    name: 'tado°',
    skill: 'tado°',
    categories: ['climate'],
    deviceTypes: ['thermostat'],
    keywords: ['tado', 'smart thermostat', 'radiator valve'],
    summary: 'tado° thermostats, TRVs and hot-water control.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME],
    localAlternative: {
      available: false,
      kind: 'cloud-only',
      detail: 'tado° Internet Bridges talk to the tado° cloud; local HTTP exists only on older firmware and is unsupported.',
    },
  },
  {
    id: 'hive',
    vendor: 'Hive',
    name: 'Hive',
    skill: 'Hive',
    categories: ['climate', 'lighting'],
    deviceTypes: ['thermostat', 'light', 'plug'],
    keywords: ['hive', 'hive active heating', 'british gas'],
    summary: 'Hive heating, hot water, lights and plugs.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME],
    localAlternative: {
      available: false,
      kind: 'cloud-only',
      detail: 'Hive is cloud-managed; the hub has no documented local API.',
    },
  },
  {
    id: 'daikin-onecta',
    vendor: 'Daikin',
    name: 'Daikin Onecta',
    skill: 'Daikin Onecta',
    categories: ['climate'],
    deviceTypes: ['thermostat'],
    keywords: ['daikin', 'onecta', 'air conditioner', 'heat pump'],
    summary: 'Daikin air conditioning and heat pumps with the Onecta module.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME],
    localAlternative: {
      available: false,
      kind: 'cloud-only',
      detail: 'The Onecta cloud is required for newer controllers; older Wi-Fi adapters are not supported by Daikin.',
    },
  },
  {
    id: 'sonos',
    vendor: 'Sonos',
    name: 'Sonos',
    skill: 'Sonos',
    categories: ['media'],
    deviceTypes: ['media_server', 'streaming'],
    keywords: ['sonos', 'play:1', 'play:5', 'beam', 'arc', 'one sl'],
    summary: 'Sonos speakers, grouping and playback control by voice.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME, 'Create favourite playlists in the Sonos app; Alexa can only start what exists there.'],
    localAlternative: {
      available: true,
      kind: 'local-upnp',
      detail: 'Sonos players expose SSDP and a local UPnP control API on port 1400; Helios discovery sees them already.',
    },
  },
  {
    id: 'lg-thinq',
    vendor: 'LG',
    name: 'LG ThinQ',
    skill: 'LG ThinQ',
    categories: ['media', 'climate'],
    deviceTypes: ['tv_lg', 'generic'],
    keywords: ['lg', 'thinq', 'oled', 'webos'],
    summary: 'LG TVs and appliances; Alexa can launch apps and change inputs on supported sets.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME],
    localAlternative: {
      available: true,
      kind: 'local-protocol',
      detail: 'LG webOS TVs have a local SSAP control API — Helios already ships an lgwebos plugin for it, which is better than routing through Alexa.',
    },
  },
  {
    id: 'smartthings',
    vendor: 'Samsung',
    name: 'SmartThings',
    skill: 'SmartThings',
    categories: ['hubs'],
    deviceTypes: ['home_automation', 'light', 'plug', 'thermostat'],
    keywords: ['smartthings', 'samsung', 'aeotec hub'],
    summary: 'A hub-wide skill that exposes every device SmartThings knows about.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME, 'Exclude devices you do not want Alexa to hear by disabling them in the SmartThings app first.'],
    localAlternative: {
      available: true,
      kind: 'local-rest',
      detail: 'SmartThings hubs serve some local endpoints, but the reliable API is cloud-based; prefer a direct protocol where the device offers one.',
    },
  },
  {
    id: 'home-assistant',
    vendor: 'Home Assistant',
    name: 'Home Assistant',
    skill: 'Home Assistant',
    categories: ['hubs'],
    deviceTypes: ['home_automation', 'light', 'plug', 'thermostat', 'camera'],
    keywords: ['home assistant', 'hass', 'homeassistant'],
    summary: 'Exposes Home Assistant entities to Alexa through the Nabu Casa cloud or a self-hosted skill.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME, 'Self-hosting the skill requires a public HTTPS endpoint and an Amazon developer account.'],
    localAlternative: {
      available: true,
      kind: 'local-rest',
      detail: 'Home Assistant has a full local REST and WebSocket API — Helios ships a homeassistant plugin and needs no Alexa at all.',
    },
  },
  {
    id: 'switchbot',
    vendor: 'SwitchBot',
    name: 'SwitchBot',
    skill: 'SwitchBot',
    categories: ['plugs', 'climate'],
    deviceTypes: ['plug', 'generic'],
    keywords: ['switchbot', 'bot', 'curtain', 'meter'],
    summary: 'SwitchBot bots, curtains, locks and sensors via the hub.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME],
    localAlternative: {
      available: false,
      kind: 'cloud-only',
      detail: 'Bluetooth devices need the SwitchBot hub; the hub itself is cloud-managed.',
    },
  },
  {
    id: 'yale-august',
    vendor: 'Yale / August',
    name: 'Yale Home',
    skill: 'Yale Home',
    categories: ['security'],
    deviceTypes: ['generic'],
    keywords: ['yale', 'august', 'smart lock', 'linus'],
    summary: 'Smart locks: lock, unlock and check status by voice.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME, 'Keep voice unlock disabled unless you have set an Alexa voice PIN — it is a physical security boundary.'],
    localAlternative: {
      available: false,
      kind: 'cloud-only',
      detail: 'Yale/August consumer locks are cloud or Bluetooth only; there is no local network API.',
    },
  },
  {
    id: 'honeywell-home',
    vendor: 'Honeywell',
    name: 'Honeywell Home',
    skill: 'Honeywell Home',
    categories: ['climate'],
    deviceTypes: ['thermostat'],
    keywords: ['honeywell', 'resideo', 't6', 't9', 'evohome'],
    summary: 'Honeywell/Resideo thermostats and evohome zones.',
    setup: [SETUP_ACCOUNT, SETUP_DISCOVER, SETUP_RENAME],
    localAlternative: {
      available: false,
      kind: 'cloud-only',
      detail: 'Honeywell Home uses the Resideo cloud API.',
    },
  },
  {
    id: 'fire-tv',
    vendor: 'Amazon',
    name: 'Fire TV',
    skill: 'Built in (no skill)',
    categories: ['media'],
    deviceTypes: ['streaming', 'androidtv'],
    keywords: ['fire tv', 'firetv', 'aftka', 'aftmm', 'fire stick', 'cube'],
    summary: 'Alexa is built into Fire TV: app launching, playback and input switching need no skill.',
    setup: [
      'Pair the remote and sign the Fire TV into the same Amazon account as the Echo.',
      'In Settings → Equipment Control, add the TV so Alexa can switch inputs and volume.',
      'Name the Fire TV in the Alexa app so “Alexa, turn on the TV” resolves to the right device.',
    ],
    localAlternative: {
      available: false,
      kind: 'cloud-only',
      detail: 'Fire TV exposes ADB and a local remote-control protocol only after developer options are enabled; Helios does not enable them for you.',
    },
  },
];

const SKILL_IDS = new Set(SKILLS.map((entry) => entry.id));

function normalise(value) {
  return String(value || '').toLowerCase();
}

function skillById(id) {
  return SKILLS.find((entry) => entry.id === id) || null;
}

function validateCatalog(catalog) {
  const errors = [];
  const seen = new Set();
  for (const entry of catalog || []) {
    if (!entry || typeof entry !== 'object') {
      errors.push('entry is not an object');
      continue;
    }
    if (!/^[a-z0-9][a-z0-9-]{1,47}$/.test(String(entry.id || ''))) errors.push(`${entry.id}: id must be a slug`);
    if (seen.has(entry.id)) errors.push(`${entry.id}: duplicate id`);
    seen.add(entry.id);
    for (const field of ['vendor', 'name', 'skill', 'summary']) {
      if (!entry[field] || typeof entry[field] !== 'string') errors.push(`${entry.id}: ${field} is required`);
    }
    if (!Array.isArray(entry.categories) || !entry.categories.length) errors.push(`${entry.id}: categories are required`);
    for (const category of entry.categories || []) {
      if (!CATEGORIES.some((item) => item.id === category)) errors.push(`${entry.id}: unknown category ${category}`);
    }
    if (!Array.isArray(entry.deviceTypes) || !entry.deviceTypes.length) errors.push(`${entry.id}: deviceTypes are required`);
    if (!Array.isArray(entry.keywords) || !entry.keywords.length) errors.push(`${entry.id}: keywords are required`);
    if (!Array.isArray(entry.setup) || entry.setup.length < 2) errors.push(`${entry.id}: at least two setup steps`);
    if (!entry.localAlternative || typeof entry.localAlternative !== 'object') {
      errors.push(`${entry.id}: localAlternative is required`);
    } else {
      if (typeof entry.localAlternative.available !== 'boolean') errors.push(`${entry.id}: localAlternative.available must be boolean`);
      if (!LOCAL_KINDS.includes(entry.localAlternative.kind)) errors.push(`${entry.id}: unknown local kind`);
      if (!entry.localAlternative.detail) errors.push(`${entry.id}: localAlternative.detail is required`);
    }
  }
  return errors;
}

/**
 * Rank catalogue entries for a device from its own recorded metadata: type,
 * manufacturer, model, name and notes. No network calls, no guessing at what
 * the user owns beyond what they already entered.
 */
function suggestForDevice(device) {
  const source = device || {};
  const haystack = [source.name, source.manufacturer, source.model, source.notes, source.room]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  const type = String(source.type || '');
  const scored = [];
  for (const entry of SKILLS) {
    let score = 0;
    let keywordHits = 0;
    const evidence = [];
    for (const keyword of entry.keywords) {
      const needle = normalise(keyword);
      if (needle && haystack.includes(needle)) {
        score += needle.length > 4 ? 3 : 2;
        keywordHits += 1;
        evidence.push(`mentions “${keyword}”`);
      }
    }
    // A device type alone is not evidence: "generic" and "plug" would make
    // every vendor look plausible. Require a name, model or note to match.
    if (keywordHits === 0) continue;
    if (entry.deviceTypes.includes(type) && type !== 'generic') {
      score += 2;
      evidence.push(`device type ${type}`);
    }
    scored.push({ skill: entry, score, evidence });
  }
  return scored
    .sort((a, b) => b.score - a.score || a.skill.name.localeCompare(b.skill.name))
    .slice(0, 4)
    .map((item) => Object.assign({ score: item.score, evidence: item.evidence }, item.skill));
}

module.exports = {
  SKILLS,
  SKILL_IDS,
  CATEGORIES,
  LOCAL_KINDS,
  skillById,
  suggestForDevice,
  validateCatalog,
};
