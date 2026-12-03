'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const schema = require('../src/shared/schema');

test('Helios Control is a widget type of its own, not a generic embed', () => {
  const meta = schema.WIDGET_KINDS.find((kind) => kind.id === 'helioscontrol');
  assert.ok(meta, 'helioscontrol widget kind is registered');
  assert.equal(meta.label, 'Helios Control');
  assert.equal(meta.group, 'Web');
  assert.equal(meta.needsDevice, false);
  assert.deepEqual(meta.defaultSize, [8, 6]);
});

test('a Helios Control widget points at the local app unless told otherwise', () => {
  const widget = schema.makeWidget('helioscontrol', { title: 'Helios Control' });
  assert.equal(widget.kind, 'helioscontrol');
  assert.equal(widget.config.url, 'http://localhost:3000');
  assert.equal(widget.config.label, 'Helios Control');

  const custom = schema.sanitiseWidget({
    kind: 'helioscontrol',
    title: 'Helios Control',
    config: { url: 'http://192.168.1.20:3000/control' },
  });
  assert.equal(custom.config.url, 'http://192.168.1.20:3000/control');
});

test('the embedded area remembers its URL across restarts', () => {
  assert.equal(schema.defaultState().ui.heliosControlUrl, 'http://localhost:3000');
  // A state written before this area existed still gets the default.
  const restored = schema.migrateState({ ui: { lastView: 'helioscontrol', heliosControlUrl: 'http://192.168.1.20:3000' } });
  assert.equal(restored.ui.heliosControlUrl, 'http://192.168.1.20:3000');
  assert.equal(schema.migrateState({}).ui.heliosControlUrl, 'http://localhost:3000');
});
