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
    // A plugin is never core: plugin.core names no instance, as core has it.
    expect(instanceOf('plugin.core')).toBe('plugin.core');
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

  test('a device topic reads back', () => {
    const t = (s) => parseDeviceTopic(s);
    expect(t('homecore/devices/hue/x/state')).toEqual({ deviceId: 'hue.x', kind: 'state' });
    expect(t('homecore/devices/hue/x/state/partial')).toEqual({ deviceId: 'hue.x', kind: 'state/partial' });
    expect(t('homecore/devices/hue/x/cmd/result')).toEqual({ deviceId: 'hue.x', kind: 'cmd/result' });
    // A local id that is also a kind's name.
    expect(t('homecore/devices/hue/state/state')).toEqual({ deviceId: 'hue.state', kind: 'state' });
    expect(t('homecore/devices/hue/cmd/cmd/result')).toEqual({ deviceId: 'hue.cmd', kind: 'cmd/result' });
    for (const bad of [
      // No instance: a device topic always has one.
      'homecore/devices/hue_x/cmd',
      'homecore/devices/hue_x/state/partial',
      'homecore/devices/hue.x/cmd',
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

  test('a device topic is built in its instance\'s branch', () => {
    expect(deviceTopic('hue.x', 'cmd')).toBe('homecore/devices/hue/x/cmd');
    for (const id of ['hue.x', 'lutron.10', 'hue-2.a_b']) {
      for (const kind of DEVICE_TOPICS) {
        const back = parseDeviceTopic(deviceTopic(id, kind));
        expect([back.deviceId, back.kind]).toEqual([id, kind]);
      }
    }
  });

  test('an id without an instance has no topic', () => {
    for (const bad of ['hue_x', '', 'Hue.x', 'hue.', undefined]) {
      expect(() => deviceTopic(bad, 'cmd')).toThrow(/not a device id/);
    }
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

  test('deviceId says when it is the plugin id that names no instance', () => {
    class Core extends Hue {
      constructor() {
        super();
        this.pluginId = 'plugin.core';
      }
    }
    expect(() => new Core().deviceId('abc')).toThrow(/plugin id "plugin.core" names no valid instance/);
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
    expect(mockClient.subscribe).toHaveBeenCalledWith('homecore/devices/lutron/10/state/partial', { qos: 1 });
    expect(mockClient.publish.mock.calls.some(([t]) => t.startsWith('homecore/devices/hue.abc'))).toBe(false);
  });

  test('a branch command reaches onCommand as instance.local', () => {
    const p = new Hue();
    p.run();
    p.registerDeviceTyped('hue.abc', 'A', 'light');
    deliver('homecore/devices/hue/abc/cmd', { on: true });
    expect(p.commands).toEqual([['hue.abc', { on: true }]]);
  });

  test('a message on a flat topic is not acted on, and is logged', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const p = new Hue();
      p.run();
      p.registerDeviceTyped('hue.abc', 'A', 'light');
      deliver('homecore/devices/hue.abc/cmd', { on: true });
      deliver('homecore/devices/hue_abc/cmd', { on: true });
      deliver('homecore/devices/sensor_1/state', { t: 20 });
      expect(p.commands).toEqual([]);
      expect(p.states).toEqual([]);
      const said = warn.mock.calls.map(([m]) => m).join('\n');
      for (const t of ['hue.abc/cmd', 'hue_abc/cmd', 'sensor_1/state']) {
        expect(said).toContain(`homecore/devices/${t}`);
      }
    } finally {
      warn.mockRestore();
    }
  });

  test.each([
    ['registerDevice', (p, id) => p.registerDevice(id, 'A', {})],
    ['registerDeviceTyped', (p, id) => p.registerDeviceTyped(id, 'A', 'light')],
    ['registerDeviceFull', (p, id) => p.registerDeviceFull(id, 'A')],
    ['subscribeCommands', (p, id) => p.subscribeCommands(id)],
    ['subscribeState', (p, id) => p.subscribeState(id)],
  ])('%s refuses an id without an instance', (_, call) => {
    const p = new Hue();
    p.run();
    for (const bad of ['hue_abc', 'abc', 'Hue.abc', 'hue.A b']) {
      expect(() => call(p, bad)).toThrow(/not a device id/);
    }
    // Nothing went out, and none of them is counted as this plugin's.
    expect(mockClient.publish).not.toHaveBeenCalled();
    expect(mockClient.subscribe).not.toHaveBeenCalledWith(
      expect.stringMatching(/^homecore\/devices\//), expect.anything());
    expect(p._devices.size).toBe(0);
  });

  test('state of another device arrives as instance.local', () => {
    const p = new Hue();
    p.run();
    deliver('homecore/devices/lutron/10/state', { on: true });
    expect(p.states).toEqual([['lutron.10', { on: true }]]);
  });

  test('stop marks an instance id offline in its branch', async () => {
    const p = new Hue();
    p.run();
    mockClient.end = jest.fn((force, opts, cb) => cb && cb());
    p.registerDeviceTyped('hue.abc', 'A', 'light');
    await p.stop();
    expect(published('homecore/devices/hue/abc/availability').map(([, b]) => b)).toEqual(['offline']);
  });

  test('a registration carries no previous_id, and passing one is warned about', () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const p = new Hue();
      p.run();
      p.registerDeviceFull('hue.abc', 'A', { deviceType: 'light', previousId: 'hue_abc' });
      const [[, body]] = published('homecore/plugins/plugin.hue/register');
      expect(JSON.parse(body)).toEqual({
        device_id: 'hue.abc', plugin_id: 'plugin.hue', name: 'A', device_type: 'light',
      });
      expect(warn.mock.calls.some(([m]) => /previousId is no longer supported/.test(m))).toBe(true);
    } finally {
      warn.mockRestore();
    }
  });

  test('a snapshot entry that is not a device id is dropped with a warning', () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-sdk-snap-'));
    const file = path.join(dir, '.published-device-ids.plugin.hue.json');
    fs.writeFileSync(file, JSON.stringify(['hue.abc', 'hue_old']));
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const p = new Hue();
      p.enableDevicePersistence(file);
      expect([...p._devices]).toEqual(['hue.abc']);
      expect(warn.mock.calls.map(([m]) => m).join('\n')).toContain('hue_old');
      // Rewritten without it, so it is said once.
      expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual(['hue.abc']);
    } finally {
      warn.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
