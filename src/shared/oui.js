'use strict';
/**
 * Small MAC OUI (vendor prefix) table.
 *
 * Discovery reads the ARP table anyway, and a vendor prefix is evidence that
 * survives a silent UPnP stack. The table is deliberately short and only lists
 * prefixes with a single well-known owner: a wrong vendor hint is worse than no
 * hint, so unknown prefixes return '' and are simply not used.
 */

const OUI = {
  // Amazon (Echo, Fire TV, Kindle)
  '0c-47-c9': 'Amazon',
  '50-dc-e7': 'Amazon',
  '68-37-e9': 'Amazon',
  '74-c2-46': 'Amazon',
  '84-d6-d0': 'Amazon',
  'ac-63-be': 'Amazon',
  'f0-27-2d': 'Amazon',
  'fc-65-de': 'Amazon',
  '40-b4-cd': 'Amazon',
  '38-f7-3d': 'Amazon',
  '44-65-0d': 'Amazon',
  '18-74-2e': 'Amazon',
  '6c-56-97': 'Amazon',
  'b4-7c-9c': 'Amazon',

  // LG Electronics / LG Innotek
  '00-1c-62': 'LG Electronics',
  '00-e0-91': 'LG Electronics',
  '10-f9-6f': 'LG Electronics',
  '2c-54-cf': 'LG Electronics',
  '3c-cd-57': 'LG Electronics',
  '58-a2-b5': 'LG Electronics',
  '6c-40-08': 'LG Electronics',
  '88-36-6c': 'LG Electronics',
  'c4-36-6c': 'LG Electronics',
  'cc-2d-1b': 'LG Electronics',

  // Samsung
  '00-12-fb': 'Samsung',
  '00-16-32': 'Samsung',
  '34-23-87': 'Samsung',
  '5c-0a-5b': 'Samsung',
  '78-1f-db': 'Samsung',
  '8c-77-12': 'Samsung',
  'c8-19-f7': 'Samsung',
  'e8-50-8b': 'Samsung',

  // Sony
  '00-13-a9': 'Sony',
  '30-f9-ed': 'Sony',
  '54-42-49': 'Sony',
  '78-84-3c': 'Sony',
  'fc-0f-e6': 'Sony',

  // Google (Chromecast, Nest, Google TV)
  '3c-5a-b4': 'Google',
  '54-60-09': 'Google',
  '6c-ad-f8': 'Google',
  'a4-77-33': 'Google',
  'f4-f5-d8': 'Google',
  '1c-f2-9a': 'Google',

  // Apple
  '00-03-93': 'Apple',
  '00-1b-63': 'Apple',
  '3c-07-54': 'Apple',
  '60-03-08': 'Apple',
  'a4-83-e7': 'Apple',
  'f0-18-98': 'Apple',

  // TP-Link
  '00-1d-0f': 'TP-Link',
  '50-c7-bf': 'TP-Link',
  'a4-2b-b0': 'TP-Link',
  'c0-25-e9': 'TP-Link',
  'ec-08-6b': 'TP-Link',

  // Ubiquiti
  '00-15-6d': 'Ubiquiti',
  '04-18-d6': 'Ubiquiti',
  '24-a4-3c': 'Ubiquiti',
  '44-d9-e7': 'Ubiquiti',
  '68-d7-9a': 'Ubiquiti',
  '78-8a-20': 'Ubiquiti',
  'f0-9f-c2': 'Ubiquiti',

  // Synology
  '00-11-32': 'Synology',
  '90-09-d0': 'Synology',

  // Cameras / NVRs
  '44-19-b6': 'Hikvision',
  '4c-bd-8f': 'Hikvision',
  '54-c4-15': 'Hikvision',
  '8c-e7-48': 'Hikvision',
  'bc-ad-28': 'Hikvision',
  'c0-56-e3': 'Hikvision',
  '3c-ef-8c': 'Dahua',
  '4c-11-bf': 'Dahua',
  '90-02-a9': 'Dahua',
  'a0-bd-1d': 'Dahua',
  'e0-50-8b': 'Dahua',

  // Philips Hue / Signify
  '00-17-88': 'Signify (Philips Hue)',
  'ec-b5-fa': 'Signify (Philips Hue)',

  // Sonos
  '00-0e-58': 'Sonos',
  '34-7e-5c': 'Sonos',
  '48-a6-b8': 'Sonos',
  '5c-aa-fd': 'Sonos',
  '78-28-ca': 'Sonos',
  'b8-e9-37': 'Sonos',

  // Roku
  'ac-3a-7a': 'Roku',
  'b0-a7-37': 'Roku',
  'cc-6d-a0': 'Roku',
  'd8-31-34': 'Roku',

  // Xiaomi
  '00-9e-c8': 'Xiaomi',
  '28-6c-07': 'Xiaomi',
  '34-ce-00': 'Xiaomi',
  '50-8f-4c': 'Xiaomi',
  '64-09-80': 'Xiaomi',
  '78-11-dc': 'Xiaomi',
  'f0-b4-29': 'Xiaomi',
};

/** Normalise AA:BB:CC:DD:EE:FF, aa-bb-cc-… or aabbcc… to the table's form. */
function normaliseMac(mac) {
  const hex = String(mac || '').toLowerCase().replace(/[^0-9a-f]/g, '');
  if (hex.length < 6) return '';
  return `${hex.slice(0, 2)}-${hex.slice(2, 4)}-${hex.slice(4, 6)}`;
}

function vendorFor(mac) {
  return OUI[normaliseMac(mac)] || '';
}

module.exports = { vendorFor, normaliseMac, OUI };
