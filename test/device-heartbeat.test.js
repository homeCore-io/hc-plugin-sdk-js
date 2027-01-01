'use strict';

// A heartbeat soon after the set of registered devices changes, so homeCore's
// count of the plugin's devices does not wait for the next regular beat.

jest.mock('mqtt');

const mqtt = require('mqtt');
const { PluginBase, PluginNotice } = require('../index');

const forgetIds = () => require('../lib/connection').liveIds.clear();

class Plugin extends PluginBase {
  constructor() { super({ pluginId: 'plugin.devbeat' }); }
  // An hour between regular beats: every other one is an extra.
  onConnect() { this.enableManagement({ intervalSecs: 3600 }); }
  onCommand() {}
}

let mockClient;
let plugin;

const beats = () => mockClient.publish.mock.calls
  .filter(([t]) => t.endsWith('/heartbeat'))
  .map(([, p]) => JSON.parse(p));

const register = (id) => plugin.registerDevice(id, 'Lamp', {});

/** A running plugin with management on; its first heartbeat is read off. */
function connected() {
  plugin = new Plugin();
  plugin.run();
  mockClient.on.mock.calls.find(([e]) => e === 'connect')[1]();
  expect(beats()).toHaveLength(1);
  mockClient.publish.mockClear();
}

beforeEach(() => {
  jest.useFakeTimers();
  mockClient = {
    on: jest.fn(),
    subscribe: jest.fn(),
    unsubscribe: jest.fn(),
    publish: jest.fn(),
    end: jest.fn((force, opts, done) => done && done()),
  };
  mqtt.connect.mockReturnValue(mockClient);
});

afterEach(() => {
  if (plugin) plugin._cancelDeviceBeat();
  plugin = null;
  jest.useRealTimers();
  jest.clearAllMocks();
  forgetIds();
});

test('a burst of registrations sends one heartbeat, with the new count', () => {
  connected();
  for (let i = 0; i < 60; i += 1) {
    register(`devbeat.d${i}`);
    jest.advanceTimersByTime(10);
  }
  jest.advanceTimersByTime(1900);
  expect(beats()).toHaveLength(0); // still inside the quiet time
  jest.advanceTimersByTime(200);
  expect(beats()).toHaveLength(1);
  expect(beats()[0].device_count).toBe(60);
  jest.advanceTimersByTime(30 * 1000);
  expect(beats()).toHaveLength(1);
});

test('changes that keep coming are reported within five seconds', () => {
  connected();
  // One a second never leaves two quiet seconds.
  for (let i = 0; i < 5; i += 1) {
    register(`devbeat.k${i}`);
    jest.advanceTimersByTime(i < 4 ? 1000 : 900);
  }
  expect(beats()).toHaveLength(0); // 4.9 s into the burst
  jest.advanceTimersByTime(200);
  expect(beats()).toHaveLength(1);
  expect(beats()[0].device_count).toBe(5);
});

test('registering a known device again sends nothing extra', () => {
  connected();
  register('devbeat.a');
  jest.advanceTimersByTime(6000);
  expect(beats()).toHaveLength(1);
  register('devbeat.a');
  expect(plugin._deviceBeatTimer).toBeNull();
  jest.advanceTimersByTime(30 * 1000);
  expect(beats()).toHaveLength(1);
});

test('removing a device sends one heartbeat, with the new count', () => {
  connected();
  register('devbeat.a');
  register('devbeat.b');
  jest.advanceTimersByTime(6000);
  expect(beats().pop().device_count).toBe(2);
  plugin.unregisterDevice('devbeat.a');
  jest.advanceTimersByTime(6000);
  expect(beats()).toHaveLength(2);
  expect(beats().pop().device_count).toBe(1);
  // Removing one that is not there is no change.
  plugin.unregisterDevice('devbeat.a');
  expect(plugin._deviceBeatTimer).toBeNull();
});

test('nothing is sent after stop, and no timer is left', async () => {
  connected();
  register('devbeat.a');
  expect(plugin._deviceBeatTimer).not.toBeNull();
  const stopped = plugin.stop();
  expect(plugin._deviceBeatTimer).toBeNull();
  await jest.advanceTimersByTimeAsync(10 * 1000);
  await stopped;
  // A change made once stopped owes nothing either.
  register('devbeat.b');
  expect(plugin._deviceBeatTimer).toBeNull();
  await jest.advanceTimersByTimeAsync(4 * 3600 * 1000);
  // Only the one that says it is stopping.
  expect(beats().map((b) => b.stopping)).toEqual([true]);
  expect(jest.getTimerCount()).toBe(0);
});

// ── the stopping heartbeat ───────────────────────────────────────────────

const topics = () => mockClient.publish.mock.calls.map(([t]) => t);

test('a stopping plugin sends one last heartbeat before its offline, and none after', async () => {
  connected();
  register('devbeat.a');
  plugin.notices.raise(PluginNotice.warning('c', 'm')); // an ordinary beat
  expect(beats()).toHaveLength(1);
  expect(beats()[0]).not.toHaveProperty('stopping');

  const stopped = plugin.stop();
  // While onStop is waited for, nothing beats: not the timer, not a notice.
  plugin._publishHeartbeat();
  plugin.notices.raise(PluginNotice.error('d', 'm'));
  await jest.advanceTimersByTimeAsync(10 * 1000);
  await stopped;

  expect(topics().slice(-3)).toEqual([
    'homecore/plugins/plugin.devbeat/heartbeat',
    'homecore/devices/devbeat/a/availability',
    'homecore/plugins/plugin.devbeat/status',
  ]);
  expect(beats()).toHaveLength(2);
  const last = beats()[1];
  expect(last.stopping).toBe(true);
  expect(last.device_count).toBe(1);
  expect(last.instance_id).toBeTruthy();
  expect(last.pid).toBe(process.pid);

  plugin._publishHeartbeat();
  plugin.notices.raise(PluginNotice.error('e', 'm'));
  register('devbeat.b');
  await plugin.stop(); // a second stop says nothing again
  await jest.advanceTimersByTimeAsync(4 * 3600 * 1000);
  expect(beats()).toHaveLength(2);
});

test('without a connection the stop goes on without the stopping heartbeat', async () => {
  connected();
  mockClient.connected = false;
  const info = jest.spyOn(console, 'info').mockImplementation(() => {});
  const stopped = plugin.stop();
  await jest.advanceTimersByTimeAsync(10 * 1000);
  await stopped;
  expect(beats()).toHaveLength(0);
  expect(info.mock.calls.flat().join(' ')).toContain('Did not send its last heartbeat');
  expect(topics().pop()).toBe('homecore/plugins/plugin.devbeat/status');
  info.mockRestore();
});

test('a stopping heartbeat that cannot be sent does not stop the stop', async () => {
  connected();
  mockClient.publish.mockImplementation((topic) => {
    if (topic.endsWith('/heartbeat')) throw new Error('no room');
  });
  const error = jest.spyOn(console, 'error').mockImplementation(() => {});
  const stopped = plugin.stop();
  await jest.advanceTimersByTimeAsync(10 * 1000);
  await stopped;
  expect(error.mock.calls.flat().join(' ')).toContain('Could not send its last heartbeat');
  expect(topics().pop()).toBe('homecore/plugins/plugin.devbeat/status');
  error.mockRestore();
});

test('a notice raised by onStop itself sends no heartbeat after the stopping one', async () => {
  connected();
  plugin.onStop = () => { plugin.notices.raise(PluginNotice.warning('bye', 'm')); };
  const stopped = plugin.stop();
  await jest.advanceTimersByTimeAsync(10 * 1000);
  await stopped;
  expect(beats().map((b) => b.stopping)).toEqual([true]);
});

test('a plugin without management sends no stopping heartbeat', async () => {
  plugin = new (class extends PluginBase {
    constructor() { super({ pluginId: 'plugin.devbeat' }); }
    onCommand() {}
  })();
  plugin.run();
  mockClient.on.mock.calls.find(([e]) => e === 'connect')[1]();
  const stopped = plugin.stop();
  await jest.advanceTimersByTimeAsync(10 * 1000);
  await stopped;
  expect(beats()).toHaveLength(0);
});

test('nothing is owed before management is on', () => {
  plugin = new (class extends PluginBase {
    constructor() { super({ pluginId: 'plugin.devbeat' }); }
    onCommand() {}
  })();
  plugin.run();
  mockClient.on.mock.calls.find(([e]) => e === 'connect')[1]();
  register('devbeat.a');
  expect(plugin._deviceBeatTimer).toBeNull();
});

test('a change with no connection is left to the heartbeat sent on reconnect', () => {
  connected();
  mockClient.connected = false;
  register('devbeat.a');
  jest.advanceTimersByTime(6000);
  expect(beats()).toHaveLength(0);
  mockClient.connected = true;
  mockClient.on.mock.calls.find(([e]) => e === 'connect')[1]();
  expect(beats()).toHaveLength(1);
  expect(beats()[0].device_count).toBe(1);
});

test('the timer does not hold the process open', () => {
  jest.useRealTimers();
  connected();
  register('devbeat.a');
  expect(plugin._deviceBeatTimer.hasRef()).toBe(false);
});
