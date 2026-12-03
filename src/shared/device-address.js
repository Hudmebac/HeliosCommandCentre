'use strict';
/**
 * Device address identity.
 *
 * A device is the same endpoint if it has the same base URL, or the same host
 * and port. Used to stop a scan result being added twice, which previously
 * produced two telemetry pollers for one box and two competing rows.
 */

function addressKey(device) {
  const source = device || {};
  const url = String(source.baseUrl || '').trim().toLowerCase().replace(/\/+$/, '');
  if (url) return `url:${url}`;
  const host = String(source.host || '').trim().toLowerCase();
  if (!host) return '';
  return `host:${host}:${Number(source.port) || 0}`;
}

function findDuplicate(devices, candidate, ignoreId) {
  const key = addressKey(candidate);
  if (!key) return null;
  return (devices || []).find((entry) => entry && entry.id !== ignoreId && addressKey(entry) === key) || null;
}

module.exports = { addressKey, findDuplicate };
