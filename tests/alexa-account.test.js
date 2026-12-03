'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const schema = require('../src/shared/schema');
const { createAlexaAccount, normaliseEndpoint, normaliseEndpoints, deviceActionIds, actionResponseError, applyStates, applyGraphqlStates, graphqlControlRequest, graphqlControlError, normaliseColor, normaliseWhite, localProxyUrl } = require('../src/main/alexa-account');

const endpoint = {
  id: 'endpoint-1',
  endpointId: 'endpoint-1',
  friendlyName: 'Hall lamp',
  displayCategories: { primary: { value: 'LIGHT' } },
  manufacturer: { value: { text: 'Signify' } },
  model: { value: { text: 'LWA017' } },
  features: [{ name: 'Alexa.PowerController' }, { name: 'Alexa.BrightnessController' }],
  legacyAppliance: {
    entityId: 'appliance-1',
    friendlyName: 'Hall lamp',
    applianceTypes: ['LIGHT'],
    actions: ['turnOn', 'turnOff', 'setBrightness'],
    applianceNetworkState: { reachable: true },
  },
};

test('Alexa GraphQL endpoints map to a stable smart-home record', () => {
  const device = normaliseEndpoint(endpoint);
  assert.equal(device.id, 'endpoint-1');
  assert.equal(device.entityId, 'appliance-1');
  assert.equal(device.name, 'Hall lamp');
  assert.equal(device.kind, 'LIGHT');
  assert.equal(device.manufacturer, 'Signify');
  assert.equal(device.model, 'LWA017');
  assert.equal(device.supportsPower, true);
  assert.equal(device.supportsBrightness, true);
  assert.equal(device.reachable, true);
  assert.equal(normaliseEndpoints([endpoint, endpoint]).length, 1);
});

test('Alexa state responses update power and brightness', () => {
  const devices = [normaliseEndpoint(endpoint)];
  applyStates(devices, {
    deviceStates: [
      {
        entity: { entityId: 'appliance-1', entityType: 'APPLIANCE' },
        capabilityStates: [
          { namespace: 'Alexa.PowerController', name: 'powerState', value: 'ON' },
          { namespace: 'Alexa.BrightnessController', name: 'brightness', value: 62 },
        ],
      },
    ],
  });
  assert.equal(devices[0].power, 'ON');
  assert.equal(devices[0].brightness, 62);
});

test('GraphQL endpoint features update power, brightness and reachability', () => {
  const devices = [normaliseEndpoint(endpoint)];
  const matched = applyGraphqlStates(devices, {
    d0: {
      id: 'endpoint-1',
      features: [
        { name: 'power', properties: [{ powerStateValue: 'ON' }] },
        { name: 'brightness', properties: [{ brightnessStateValue: 62 }] },
        { name: 'color', properties: [{ colorStateValue: { hue: 120, saturation: 0.5, brightness: 0.8 } }] },
        { name: 'connectivity', properties: [{ reachabilityStatusValue: 'OK' }] },
      ],
    },
  });
  assert.equal(devices[0].power, 'ON');
  assert.equal(devices[0].brightness, 62);
  assert.deepEqual(devices[0].color, { hue: 120, saturation: 0.5, brightness: 0.8 });
  assert.equal(devices[0].reachable, true);
  assert.deepEqual([...matched], ['endpoint-1']);
});

test('colour-capable lights expose colour and parse colour state', () => {
  const colourEndpoint = JSON.parse(JSON.stringify(endpoint));
  colourEndpoint.features.push({ name: 'Alexa.ColorController' });
  colourEndpoint.legacyAppliance.actions.push('setColor');
  const device = normaliseEndpoint(colourEndpoint);
  assert.equal(device.supportsColor, true);
  assert.equal(device.supportsBrightness, true);
  applyStates([device], {
    deviceStates: [
      {
        entityId: 'appliance-1',
        capabilityStates: [
          { namespace: 'Alexa.ColorController', name: 'color', value: { hue: 120, saturation: 0.5, brightness: 0.8 } },
        ],
      },
    ],
  });
  assert.deepEqual(device.color, { hue: 120, saturation: 0.5, brightness: 0.8 });
});

test('colour input accepts hex and normalises percentage brightness', () => {
  assert.deepEqual(normaliseColor('#ff0000'), { hue: 0, saturation: 1, brightness: 1 });
  assert.deepEqual(normaliseColor({ hue: 240, saturation: 100, brightness: 50 }), { hue: 240, saturation: 1, brightness: 0.5 });
  assert.equal(normaliseColor('not-a-colour'), null);
});

test('white temperature uses the native Alexa feature and sets brightness too', () => {
  const whiteEndpoint = JSON.parse(JSON.stringify(endpoint));
  whiteEndpoint.features.push({ name: 'colorTemperature' });
  whiteEndpoint.legacyAppliance.actions.push('setColorTemperature');
  const device = normaliseEndpoint(whiteEndpoint);
  assert.equal(device.supportsColorTemperature, true);
  applyGraphqlStates([device], {
    d0: {
      id: 'endpoint-1',
      features: [{ name: 'colorTemperature', properties: [{ colorTemperatureInKelvinStateValue: 2700 }] }],
    },
  });
  assert.equal(device.colorTemperature, 2700);

  const white = graphqlControlRequest(device, 'setColorTemperature', { kelvin: 2700, brightness: 30 });
  assert.equal(white.variables.kelvin, 2700);
  assert.equal(white.variables.level, 30);
  assert.equal(white.level, 30);
  assert.match(white.query, /featureName: colorTemperature/);
  assert.match(white.query, /setColorTemperature/);
  assert.match(white.query, /colorTemperatureInKelvin/);
  assert.match(white.query, /featureName: brightness/);

  const colour = graphqlControlRequest(device, 'setColor', { hue: 0, saturation: 0, brightness: 0.3 });
  assert.match(colour.query, /featureName: brightness/);
  assert.equal(colour.level, 30);
  assert.deepEqual(normaliseWhite({ kelvin: 6500, brightness: 100 }), { kelvin: 6500, brightness: 100, label: '' });
});

test('the Alexa device-list widget keeps its dashboard selection and columns', () => {
  const widget = schema.sanitiseWidget({
    kind: 'alexa-list',
    title: 'Alexa devices',
    config: { deviceIds: 'one,two', columns: '3', showBrightness: true, showColor: true },
  });
  assert.equal(widget.kind, 'alexa-list');
  assert.equal(widget.config.deviceIds, 'one,two');
  assert.equal(widget.config.columns, '3');
  assert.equal(widget.config.showColor, true);
});

test('Alexa controls prefer endpoint IDs and reject failed control responses', () => {
  const device = normaliseEndpoint(endpoint);
  assert.deepEqual(deviceActionIds(device), ['endpoint-1', 'appliance-1']);
  assert.equal(actionResponseError({ controlResponses: [{ status: 'SUCCESS' }] }), '');
  assert.equal(actionResponseError({ errors: [{ code: 'ENDPOINT_UNREACHABLE' }] }), 'ENDPOINT_UNREACHABLE');
  assert.match(actionResponseError({ controlResponses: [{ status: 'FAILURE', message: 'device offline' }] }), /device offline/);
});

test('Alexa controls use GraphQL feature mutations and reject failed responses', () => {
  const device = normaliseEndpoint(endpoint);
  const power = graphqlControlRequest(device, 'turnOn');
  assert.equal(power.variables.endpointId, 'endpoint-1');
  assert.equal(power.variables.operation, 'turnOn');
  assert.match(power.query, /setEndpointFeatures/);
  assert.match(power.query, /featureName: power/);

  const brightness = graphqlControlRequest(device, 'setBrightness', 62);
  assert.equal(brightness.variables.value, 62);
  assert.match(brightness.query, /featureName: brightness/);
  assert.match(brightness.query, /brightness: \$value/);

  const colourDevice = normaliseEndpoint(
    Object.assign({}, endpoint, {
      features: endpoint.features.concat([{ name: 'color' }]),
      legacyAppliance: Object.assign({}, endpoint.legacyAppliance, { actions: endpoint.legacyAppliance.actions.concat(['setColor']) }),
    })
  );
  const colour = graphqlControlRequest(colourDevice, 'setColor', '#ff0000');
  assert.equal(colour.variables.hue, 0);
  assert.equal(colour.variables.saturation, 1);
  assert.equal(colour.variables.brightness, 1);
  assert.match(colour.query, /featureName: color/);

  assert.equal(
    graphqlControlError({ data: { setEndpointFeatures: { featureControlResponses: [{ code: 'SUCCESS' }], errors: [] } } }),
    ''
  );
  assert.match(
    graphqlControlError({ data: { setEndpointFeatures: { featureControlResponses: [], errors: [{ code: 'ENDPOINT_UNREACHABLE' }] } } }),
    /ENDPOINT_UNREACHABLE/
  );
  assert.match(graphqlControlError({ errors: [{ message: 'bad query' }] }), /bad query/);
  assert.match(
    graphqlControlError({ data: { setEndpointFeatures: { featureControlResponses: [{ code: 'FAILED' }], errors: [] } } }),
    /FAILED/
  );
});

test('sign-in proxy URLs are loopback-only', () => {
  assert.equal(localProxyUrl('http://127.0.0.1:3456/'), 'http://127.0.0.1:3456/');
  assert.equal(localProxyUrl('http://127.0.0.1:3456/www.amazon.co.uk/'), 'http://127.0.0.1:3456/www.amazon.co.uk/');
  assert.equal(localProxyUrl('http://192.168.0.10:3456/'), '');
  assert.equal(localProxyUrl('http://localhost:3456/'), '');
  assert.equal(localProxyUrl('https://127.0.0.1:3456/'), '');
  assert.equal(localProxyUrl('http://evil.example:3456/'), '');
  assert.equal(localProxyUrl('not a url'), '');
});

test('account status is disconnected until a session exists', () => {
  const state = schema.defaultState();
  const store = {
    get: () => state,
    update: (mutator) => {
      mutator(state);
      return { state };
    },
  };
  const account = createAlexaAccount({
    store,
    secrets: {
      list: () => [],
      get: () => null,
      set: () => {
        throw new Error('not used');
      },
      remove: () => false,
    },
    audit: { append: () => {} },
    log: () => {},
  });
  const status = account.status();
  assert.equal(status.state, 'disconnected');
  assert.equal(status.official, false);
  assert.equal(status.devices.length, 0);
  assert.ok(status.regions.some((region) => region.value === 'amazon.co.uk'));
});
