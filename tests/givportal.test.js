'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const schema = require('../src/shared/schema');

test('the GivEnergy portal opens on the dashboard and remembers its page', () => {
  assert.equal(schema.defaultState().ui.givenergyPortalUrl, 'https://givenergy.cloud/dashboard');
  // A state written before this view existed still gets the default.
  const restored = schema.migrateState({ ui: { lastView: 'givportal' } });
  assert.equal(restored.ui.givenergyPortalUrl, 'https://givenergy.cloud/dashboard');
  const kept = schema.migrateState({ ui: { givenergyPortalUrl: 'https://givenergy.cloud/inverter/FA2411G150' } });
  assert.equal(kept.ui.givenergyPortalUrl, 'https://givenergy.cloud/inverter/FA2411G150');
});

test('only the GivEnergy portal origin is accepted over https', () => {
  assert.equal(
    schema.portalUrl('https://givenergy.cloud/inverter/FA2411G150'),
    'https://givenergy.cloud/inverter/FA2411G150'
  );
  assert.equal(schema.portalUrl('https://app.givenergy.cloud/x'), 'https://app.givenergy.cloud/x');
  // Plain http, other hosts and script URLs are refused.
  assert.equal(schema.portalUrl('http://givenergy.cloud/dashboard'), '');
  assert.equal(schema.portalUrl('https://evil.example/givenergy.cloud'), '');
  assert.equal(schema.portalUrl('https://givenergy.cloud.evil.example/'), '');
  assert.equal(schema.portalUrl('javascript:alert(1)'), '');
  assert.equal(schema.portalUrl('not a url'), '');
});
