'use strict';

// stop() against a broker that is not there, with the real mqtt.js. Its
// graceful end() waits for every queued QoS 1 message to be acknowledged and
// stops reconnecting meanwhile, so with no broker it never calls back. stop()
// must still resolve and free the id: before, a second run() in the same
// process threw DuplicatePluginError for good.
//
// Port 1 on loopback: nothing listens there, so every connect is refused at
// once. No broker is contacted.

const { PluginBase, DuplicatePluginError } = require('../index');
const connection = require('../lib/connection');

class Plugin extends PluginBase {
  constructor() {
    super({ pluginId: 'plugin.stop_unreachable', brokerHost: '127.0.0.1', brokerPort: 1 });
  }

  onCommand() {}
}

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

test('stop() resolves and frees the id when the broker is unreachable', async () => {
  const first = new Plugin();
  const client = first.run();
  // Queued while offline: QoS 1 availability and status.
  first.registerDeviceTyped('light.01', 'One', 'light');
  first.publishCommandResult('light.01', true);

  const started = Date.now();
  await first.stop();
  expect(Date.now() - started).toBeLessThan(3000);
  expect(client.disconnecting || client.disconnected).toBe(true);
  expect([...connection.liveIds]).not.toContain('plugin.stop_unreachable@127.0.0.1:1');

  // The id is free: a fresh instance runs instead of DuplicatePluginError.
  const second = new Plugin();
  let secondClient;
  expect(() => { secondClient = second.run(); }).not.toThrow(DuplicatePluginError);
  await second.stop();
  expect(secondClient.disconnecting || secondClient.disconnected).toBe(true);
  expect(connection.liveIds.size).toBe(0);
}, 10000);
