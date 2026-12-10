'use strict';

// Device ids with an instance (`hue.x`) and their topics. The vectors are
// core's (hc-types/src/device_id.rs), so the SDK and core agree.

jest.mock('mqtt');

const mqtt = require('mqtt');
const {
  PluginBase,
  instanceOf,
  validLocalId,
  splitDeviceId,
  deviceTopic,
  parseDeviceTopic,
  isTransitionCopy,
  localId,
  deviceIdFor,
  DEVICE_TOPICS,
  LOCAL_ID_MAX,
} = require('../index');

afterEach(() => require('../lib/connection').liveIds.clear());

describe('device ids', () => {
  test('a plugin id names its instance', () => {
    expect(instanceOf('plugin.hue')).toBe('hue');
    expect(instanceOf('plugin.hue-2')).toBe('hue-2');
    expect(instanceOf('core.glue')).toBe('core');
    expect(instanceOf('core.mode')).toBe('core');
    expect(instanceOf('hue')).toBe('hue');
  });

  test('ids are safe everywhere as they are', () => {
    expect(splitDeviceId('hue.001788_light_a')).toEqual(['hue', '001788_light_a']);
    expect(splitDeviceId('lutron.10')).toEqual(['lutron', '10']);
    expect(splitDeviceId('hue-2.x')).toEqual(['hue-2', 'x']);
    for (const bad of [
      'hue', 'hue.', '.x', 'Hue.x', 'hue.X', 'hue.a/b', 'hue.a+b', 'hue.a#', 'hue.a b',
      '2hue.x', 'hue._x',
    ]) {
      expect([bad, splitDeviceId(bad)]).toEqual([bad, null]);
    }
    expect(validLocalId('a'.repeat(LOCAL_ID_MAX))).toBe(true);
    expect(validLocalId('a'.repeat(LOCAL_ID_MAX + 1))).toBe(false);
    expect(validLocalId('a\n')).toBe(false);
  });

  test('a device topic reads back in either shape', () => {
    const t = (s) => {
      const d = parseDeviceTopic(s);
      return d && [d.deviceId, d.kind, d.branch];
    };
    expect(t('homecore/devices/hue/x/state')).toEqual(['hue.x', 'state', true]);
    expect(t('homecore/devices/hue/x/state/partial')).toEqual(['hue.x', 'state/partial', true]);
    expect(t('homecore/devices/hue/x/cmd/result')).toEqual(['hue.x', 'cmd/result', true]);
    expect(t('homecore/devices/hue_x/cmd')).toEqual(['hue_x', 'cmd', false]);
    expect(t('homecore/devices/hue_x/state/partial')).toEqual(['hue_x', 'state/partial', false]);
    expect(t('homecore/devices/hue_x/cmd/result')).toEqual(['hue_x', 'cmd/result', false]);
    // A local id that is also a kind's name.
    expect(t('homecore/devices/hue/state/state')).toEqual(['hue.state', 'state', true]);
    expect(t('homecore/devices/hue/cmd/cmd/result')).toEqual(['hue.cmd', 'cmd/result', true]);
    for (const bad of [
      'homecore/devices/state',
      'homecore/devices//state',
      'homecore/devices/+/state',
      'homecore/devices/hue/+/cmd',
      'homecore/devices/#',
      'homecore/devices/Hue/x/state',
      'homecore/devices/hue/X/state',
      'homecore/devices/a/b/c/state',
      'homecore/devices/hue_x/whatever',
      'homecore/plugins/hue/state',
    ]) {
      expect([bad, t(bad)]).toEqual([bad, null]);
    }
  });

  test('a device topic is built in the shape its id has', () => {
    expect(deviceTopic('hue.x', 'cmd')).toBe('homecore/devices/hue/x/cmd');
    expect(deviceTopic('hue_x', 'cmd')).toBe('homecore/devices/hue_x/cmd');
    for (const id of ['hue.x', 'lutron.10', 'hue_x']) {
      for (const kind of DEVICE_TOPICS) {
        const back = parseDeviceTopic(deviceTopic(id, kind));
        expect([back.deviceId, back.kind]).toEqual([id, kind]);
      }
    }
  });

  // TRANSITION(plugin-identity): goes with isTransitionCopy, when core stops doubling commands.
  test('only the flat copy of an id with an instance is the transition copy', () => {
    expect(isTransitionCopy(parseDeviceTopic('homecore/devices/hue.x/cmd'))).toBe(true);
    expect(isTransitionCopy(parseDeviceTopic('homecore/devices/hue/x/cmd'))).toBe(false);
    expect(isTransitionCopy(parseDeviceTopic('homecore/devices/hue_x/cmd'))).toBe(false);
  });

  test('a local id is built safe from parts', () => {
    expect(localId(['Bridge 1', 'light', '00:17:88'])).toBe('bridge_1_light_00_17_88');
    expect(localId(['RINCON_000E58', ''])).toBe('rincon_000e58');
    expect(localId(['  --a//b--  '])).toBe('a_b');
    expect(localId(['Ünï'])).toBe('n');
    expect(localId(['', '  '])).toBeNull();
    expect(localId(['a'.repeat(LOCAL_ID_MAX + 1)])).toBeNull();
    expect(deviceIdFor('plugin.hue', 'abc')).toBe('hue.abc');
    expect(deviceIdFor('plugin.hue-2', 'x')).toBe('hue-2.x');
    expect(deviceIdFor('plugin.hue', 'A b')).toBeNull();
    expect(deviceIdFor('plugin.Hue', 'a')).toBeNull();
  });
});

describe('a plugin with instance ids', () => {
  let mockClient;

  class Hue extends PluginBase {
    constructor() {
      super({ pluginId: 'plugin.hue' });
      this.commands = [];
      this.states = [];
    }

    onCommand(deviceId, payload) { this.commands.push([deviceId, payload]); }

    onState(deviceId, state) { this.states.push([deviceId, state]); }
  }

  beforeEach(() => {
    mockClient = {
      on: jest.fn(), subscribe: jest.fn(), unsubscribe: jest.fn(), publish: jest.fn(),
    };
    mqtt.connect.mockReturnValue(mockClient);
  });
  afterEach(() => jest.clearAllMocks());

  const deliver = (topic, body) => {
    const handler = mockClient.on.mock.calls.find(([e]) => e === 'message')[1];
    handler(topic, Buffer.from(JSON.stringify(body)), { retain: false });
  };
  const published = (topic) => mockClient.publish.mock.calls.filter(([t]) => t === topic);

  test('deviceId builds instance.local and refuses an unsafe local id', () => {
    const p = new Hue();
    expect(p.deviceId('abc')).toBe('hue.abc');
    expect(() => p.deviceId('A b')).toThrow(/not a valid local device id/);
    expect(() => p.deviceId('a'.repeat(LOCAL_ID_MAX + 1))).toThrow();
  });

  test('every topic of an instance id is in the branch', () => {
    const p = new Hue();
    p.run();
    const id = p.deviceId('abc');
    p.registerDeviceTyped(id, 'A', 'light');
    expect(mockClient.subscribe).toHaveBeenCalledWith('homecore/devices/hue/abc/cmd', { qos: 1 });
    p.publishState(id, { on: true });
    p.publishStatePartial(id, { on: false });
    p.publishAvailability(id, true);
    p.registerDeviceSchema(id, {});
    p.setAlerts(id, []);
    p.publishCommandResult(id, true);
    for (const kind of ['state', 'state/partial', 'availability', 'schema', 'alerts', 'cmd/result']) {
      expect([kind, published(`homecore/devices/hue/abc/${kind}`).length]).toEqual([kind, 1]);
    }
    p.subscribeState('lutron.10');
    expect(mockClient.subscribe).toHaveBeenCalledWith('homecore/devices/lutron/10/state', { qos: 1 });
    expect(mockClient.publish.mock.calls.some(([t]) => t.startsWith('homecore/devices/hue.abc'))).toBe(false);
  });

  // TRANSITION(plugin-identity): the transition-copy half goes when core stops doubling commands.
  test('a branch command reaches onCommand as instance.local; the transition copy does not', () => {
    const p = new Hue();
    p.run();
    p.registerDeviceTyped('hue.abc', 'A', 'light');
    deliver('homecore/devices/hue/abc/cmd', { on: true });
    deliver('homecore/devices/hue.abc/cmd', { on: true });
    expect(p.commands).toEqual([['hue.abc', { on: true }]]);
  });

  // TRANSITION(plugin-identity): goes with the flat topics.
  test('a flat id still works on the flat topic', () => {
    const p = new Hue();
    p.run();
    p.registerDeviceTyped('hue_abc', 'A', 'light');
    expect(mockClient.subscribe).toHaveBeenCalledWith('homecore/devices/hue_abc/cmd', { qos: 1 });
    deliver('homecore/devices/hue_abc/cmd', { on: false });
    expect(p.commands).toEqual([['hue_abc', { on: false }]]);
    p.publishState('hue_abc', { on: false });
    expect(published('homecore/devices/hue_abc/state')).toHaveLength(1);
  });

  test('state of another device arrives in either shape', () => {
    const p = new Hue();
    p.run();
    deliver('homecore/devices/lutron/10/state', { on: true });
    deliver('homecore/devices/sensor_1/state', { t: 20 });
    expect(p.states).toEqual([['lutron.10', { on: true }], ['sensor_1', { t: 20 }]]);
  });

  test('stop marks an instance id offline in its branch', async () => {
    const p = new Hue();
    p.run();
    mockClient.end = jest.fn((force, opts, cb) => cb && cb());
    p.registerDeviceTyped('hue.abc', 'A', 'light');
    await p.stop();
    expect(published('homecore/devices/hue/abc/availability').map(([, b]) => b)).toEqual(['offline']);
  });

  // TRANSITION(plugin-identity): this and the next go with previousId.
  test('previousId is sent as previous_id, and the old id is no longer one of the plugin\'s', () => {
    const p = new Hue();
    p.run();
    p.registerDeviceTyped('hue_abc', 'A', 'light');
    mockClient.publish.mockClear();
    p.registerDeviceFull('hue.abc', 'A', { deviceType: 'light', previousId: 'hue_abc' });
    const [[, body]] = published('homecore/plugins/plugin.hue/register');
    expect(JSON.parse(body)).toEqual({
      device_id: 'hue.abc', plugin_id: 'plugin.hue', name: 'A', device_type: 'light', previous_id: 'hue_abc',
    });
    expect(mockClient.unsubscribe).toHaveBeenCalledWith('homecore/devices/hue_abc/cmd');
    // A reconcile never unregisters the renamed id.
    expect(p.reconcileDevices(['hue.abc']).staleUnregistered).toEqual([]);
    expect(published('homecore/plugins/plugin.hue/unregister')).toHaveLength(0);
  });

  test('no previous_id without previousId', () => {
    const p = new Hue();
    p.run();
    p.registerDeviceFull('hue.abc', 'A', { deviceType: 'light', previousId: '  ' });
    const [[, body]] = published('homecore/plugins/plugin.hue/register');
    expect(JSON.parse(body)).not.toHaveProperty('previous_id');
  });
});
