'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const net = require('node:net');
const {
  encodeLength, connectPacket, subscribePacket, publishPacket, createParser, MqttClient,
} = require('../src/main/mqtt');

/** A deliberately tiny broker: CONNACK, SUBACK, then one PUBLISH. */
function fakeBroker(topic, payload) {
  const server = net.createServer((socket) => {
    let buffer = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      while (buffer.length >= 2) {
        const type = buffer[0] >> 4;
        let multiplier = 1;
        let length = 0;
        let index = 1;
        let byte;
        do {
          if (index >= buffer.length) return;
          byte = buffer[index];
          length += (byte & 0x7f) * multiplier;
          multiplier *= 128;
          index += 1;
        } while (byte & 0x80);
        if (buffer.length < index + length) return;
        const body = buffer.slice(index, index + length);
        buffer = buffer.slice(index + length);
        if (type === 1) socket.write(Buffer.from([0x20, 0x02, 0x00, 0x00]));
        if (type === 8) {
          const packetId = body.readUInt16BE(0);
          socket.write(Buffer.from([0x90, 0x03, packetId >> 8, packetId & 0xff, 0x00]));
          setTimeout(() => socket.write(publishPacket(topic, payload)), 30);
        }
        if (type === 12) socket.write(Buffer.from([0xd0, 0x00]));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port }));
  });
}

test('mqtt variable-length encoding matches the spec', () => {
  assert.deepEqual([...encodeLength(0)], [0]);
  assert.deepEqual([...encodeLength(127)], [127]);
  assert.deepEqual([...encodeLength(128)], [128, 1]);
  assert.deepEqual([...encodeLength(321)], [193, 2]);
});

test('connect packet carries protocol, client id and credentials', () => {
  const packet = connectPacket({ clientId: 'helios_test', username: 'u', password: 'p' });
  assert.equal(packet[0] >> 4, 1);
  const text = packet.toString('utf8');
  assert.ok(text.includes('MQTT'));
  assert.ok(text.includes('helios_test'));
  assert.ok(text.includes('u'));
  assert.ok(text.includes('p'));
});

test('parser handles fragmented and coalesced packets', () => {
  const parser = createParser();
  const bytes = Buffer.concat([connectPacket({ clientId: 'abc' }), subscribePacket('a/b', 0, 1)]);
  assert.equal(parser.push(bytes.slice(0, 5)).length, 0);
  const packets = parser.push(bytes.slice(5));
  assert.equal(packets.length, 2);
  assert.equal(packets[0].type, 1);
  assert.equal(packets[1].type, 8);
});

test('client connects, subscribes and receives a published message', async (t) => {
  const { server, port } = await fakeBroker('home/hall/temp', '21.4');
  t.after(() => server.close());
  const client = new MqttClient({ url: `mqtt://127.0.0.1:${port}`, reconnect: false, clientId: 'helios_test' });
  await client.connect();
  const message = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('no message received')), 2500);
    client.on('message', (topic, payload) => {
      clearTimeout(timer);
      resolve({ topic, payload });
    });
    client.subscribe('home/hall/temp', 0);
  });
  assert.equal(message.topic, 'home/hall/temp');
  assert.equal(message.payload, '21.4');
  client.close();
});
