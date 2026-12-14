'use strict';

// A plugin handler that throws, or whose promise rejects, still gets its
// management request a reply, as the Rust SDK does after a panic: core is not
// left waiting out its timeout, and the plugin keeps answering.

jest.mock('mqtt');

const fs = require('fs');
const mqtt = require('mqtt');
const { PluginBase, Capabilities, Action, deviceTopic } = require('../index');

afterEach(() => require('../lib/connection').liveIds.clear());

const b64 = (s) => Buffer.from(s).toString('base64');

class FailingPlugin extends PluginBase {
  constructor() {
    super({ pluginId: 'plugin.test' });
    this.files = [];
  }

  onCommand() {}

  onAction(action, params, ctx) {
    if (params.file_path) this.files.push(params.file_path);
    switch (action) {
      case 'fine': return { done: true };
      case 'boom_sync': throw new Error('sync handler blew up');
      case 'boom_async': return Promise.reject(new Error('async handler blew up'));
      case 'unsendable': return { n: 1n };  // JSON.stringify throws on a BigInt
      case 'stream_sync': throw new Error('stream handler blew up');
      case 'stream_async': return Promise.reject(new Error('stream handler rejected'));
      default: return null;
    }
  }

  onSetConfig(config) {
    // Not an Error: the reply carries String(value), cut to 500 characters.
    if (config.long) throw 'x'.repeat(600);
    throw new Error('onSetConfig blew up');
  }

  onApiAccess() {
    return Promise.reject(new Error('onApiAccess rejected'));
  }
}

describe('a handler that throws or rejects', () => {
  let mockClient;
  let errors;
  let unhandled;
  const onUnhandled = (err) => unhandled.push(err);

  beforeEach(() => {
    mockClient = { on: jest.fn(), subscribe: jest.fn(), unsubscribe: jest.fn(), publish: jest.fn() };
    mqtt.connect.mockReturnValue(mockClient);
    errors = jest.spyOn(console, 'error').mockImplementation(() => {});
    unhandled = [];
    process.on('unhandledRejection', onUnhandled);
  });

  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    errors.mockRestore();
    jest.clearAllMocks();
  });

  const setup = () => {
    const plugin = new FailingPlugin();
    plugin.run();
    plugin.enableManagement({
      intervalSecs: 3600,
      capabilities: new Capabilities([
        new Action({ id: 'fine', label: 'Fine' }),
        new Action({ id: 'boom_sync', label: 'Sync' }),
        new Action({ id: 'boom_async', label: 'Async' }),
        new Action({ id: 'unsendable', label: 'Unsendable' }),
        new Action({ id: 'stream_sync', label: 'Stream', stream: true }),
        new Action({ id: 'stream_async', label: 'Stream', stream: true }),
      ]),
    });
    plugin._configPath = '/nonexistent/never-written.toml';
    return plugin;
  };

  const send = (body) => {
    const handler = mockClient.on.mock.calls.find(([e]) => e === 'message')[1];
    handler('homecore/plugins/plugin.test/manage/cmd', Buffer.from(JSON.stringify(body)));
  };
  const settle = () => new Promise((r) => setTimeout(r, 20));
  const reply = (rid) => mockClient.publish.mock.calls
    .filter(([t]) => t.endsWith('/manage/response'))
    .map(([, p]) => JSON.parse(p))
    .filter((r) => r.request_id === rid);
  // Logged with the error itself, so its stack is printed.
  const loggedWithStack = (message) => errors.mock.calls.some(
    (args) => args.some((a) => a instanceof Error && a.message === message && a.stack),
  );

  test.each([
    ['boom_sync', 'sync handler blew up'],
    ['boom_async', 'async handler blew up'],
  ])('%s gets an error reply, is logged, and the next request is answered', async (action, message) => {
    setup();
    send({ action, request_id: 'x1' });
    await settle();
    expect(reply('x1')).toEqual([{
      request_id: 'x1', status: 'error', error: `action failed: ${message}`,
    }]);
    expect(loggedWithStack(message)).toBe(true);
    send({ action: 'fine', request_id: 'x2' });
    await settle();
    expect(reply('x2')).toEqual([{ request_id: 'x2', status: 'ok', done: true }]);
    expect(unhandled).toEqual([]);
  });

  test('a result that cannot be sent is an error reply, not an unhandled rejection', async () => {
    setup();
    send({ action: 'unsendable', request_id: 'u1' });
    await settle();
    expect(reply('u1')).toEqual([{
      request_id: 'u1',
      status: 'error',
      error: 'the plugin failed while handling unsendable: Do not know how to serialize a BigInt',
    }]);
    expect(unhandled).toEqual([]);
  });

  test('an action sent a file that throws gets an error reply, and the file is removed', async () => {
    const plugin = setup();
    const id = `t${process.pid}f`;
    send({ request_id: 'c1', action: 'upload_chunk', upload_id: id, offset: 0, data: b64('backup') });
    send({ request_id: 'r1', action: 'boom_sync', upload: { id, size: 6, name: 'x.json' } });
    await settle();
    expect(reply('r1')).toEqual([{
      request_id: 'r1', status: 'error', error: 'action failed: sync handler blew up',
    }]);
    expect(plugin.files).toHaveLength(1);
    await settle();
    expect(fs.existsSync(plugin.files[0])).toBe(false);
  });

  test('onSetConfig that throws gets an error reply rather than escaping the message handler', async () => {
    setup();
    expect(() => send({ action: 'set_config', request_id: 's1', config: { a: 1 } })).not.toThrow();
    expect(reply('s1')).toEqual([{
      request_id: 's1', status: 'error', error: 'the plugin failed while handling set_config: onSetConfig blew up',
    }]);
    expect(loggedWithStack('onSetConfig blew up')).toBe(true);
    send({ action: 'ping', request_id: 's2' });
    expect(reply('s2')).toEqual([{ request_id: 's2', status: 'ok' }]);
  });

  test('a thrown value that is not an Error is sent as a string, cut to 500 characters', () => {
    setup();
    send({ action: 'set_config', request_id: 's3', config: { long: true } });
    expect(reply('s3')).toEqual([{
      request_id: 's3',
      status: 'error',
      error: `the plugin failed while handling set_config: ${'x'.repeat(500)}`,
    }]);
  });

  test('api_access whose hook rejects keeps the grant and answers ok, as Rust does', async () => {
    const plugin = setup();
    send({ action: 'api_access', request_id: 'a1', url: 'http://h/api/v1', key: 'k', scopes: [] });
    await settle();
    expect(reply('a1')).toEqual([{ request_id: 'a1', status: 'ok' }]);
    expect(plugin.apiAccess).not.toBeNull();
    expect(loggedWithStack('onApiAccess rejected')).toBe(true);
    expect(unhandled).toEqual([]);
  });

  test.each([
    ['stream_sync', 'stream handler blew up'],
    ['stream_async', 'stream handler rejected'],
  ])('%s ends its stream with an error and leaves the active streams', async (action, message) => {
    const plugin = setup();
    send({ action, request_id: 'st1' });
    expect(reply('st1')[0].status).toBe('accepted');
    await settle();
    const events = mockClient.publish.mock.calls
      .filter(([t, p]) => t === 'homecore/plugins/plugin.test/commands/st1/events' && p !== '')
      .map(([, p]) => JSON.parse(p));
    expect(events).toHaveLength(1);
    expect(events[0].stage).toBe('error');
    expect(events[0].message).toContain(message);
    expect(plugin._activeStreams.size).toBe(0);
    expect(loggedWithStack(message)).toBe(true);
    send({ action: 'fine', request_id: 'st2' });
    await settle();
    expect(reply('st2')[0].status).toBe('ok');
    expect(unhandled).toEqual([]);
  });
});

// The MQTT retain flag on a cross-device state, as run_managed_with_state_retain
// passes it in the Rust SDK: true for the broker's stored copy, false live.
describe('onState is told whether a state was retained', () => {
  let mockClient;

  beforeEach(() => {
    mockClient = { on: jest.fn(), subscribe: jest.fn(), unsubscribe: jest.fn(), publish: jest.fn() };
    mqtt.connect.mockReturnValue(mockClient);
  });
  afterEach(() => jest.clearAllMocks());

  // mqtt.js calls a 'message' listener with (topic, payload, packet).
  const deliver = (deviceId, state, retain) => {
    const handler = mockClient.on.mock.calls.find(([e]) => e === 'message')[1];
    const payload = Buffer.from(JSON.stringify(state));
    handler(deviceTopic(deviceId, 'state'), payload, { cmd: 'publish', retain, payload });
  };

  test('true for a retained delivery, false for a live one', () => {
    class Consumer extends PluginBase {
      constructor() { super({ pluginId: 'plugin.test' }); this.seen = []; }
      onCommand() {}
      onState(deviceId, state, retained) { this.seen.push([deviceId, state, retained]); }
    }
    const plugin = new Consumer();
    plugin.run();
    plugin.subscribeState('sensor.a');
    deliver('sensor.a', { t: 20 }, true);
    deliver('sensor.a', { t: 21 }, false);
    expect(plugin.seen).toEqual([
      ['sensor.a', { t: 20 }, true],
      ['sensor.a', { t: 21 }, false],
    ]);
  });

  test('a callback written with two parameters keeps working', () => {
    class Old extends PluginBase {
      constructor() { super({ pluginId: 'plugin.test' }); this.seen = []; }
      onCommand() {}
      onState(deviceId, state) { this.seen.push([deviceId, state]); }
    }
    const plugin = new Old();
    plugin.run();
    deliver('sensor.a', { t: 20 }, true);
    expect(plugin.seen).toEqual([['sensor.a', { t: 20 }]]);
  });
});

describe('a followed device\'s partial updates go to onStatePartial', () => {
  let mockClient;

  beforeEach(() => {
    mockClient = { on: jest.fn(), subscribe: jest.fn(), unsubscribe: jest.fn(), publish: jest.fn() };
    mqtt.connect.mockReturnValue(mockClient);
  });
  afterEach(() => jest.clearAllMocks());

  test('a partial reaches onStatePartial, never onState', () => {
    class Consumer extends PluginBase {
      constructor() { super({ pluginId: 'plugin.test' }); this.whole = []; this.parts = []; }
      onCommand() {}
      onState(deviceId, state) { this.whole.push([deviceId, state]); }
      onStatePartial(deviceId, patch) { this.parts.push([deviceId, patch]); }
    }
    const plugin = new Consumer();
    plugin.run();
    plugin.subscribeState('sensor.a');
    const handler = mockClient.on.mock.calls.find(([e]) => e === 'message')[1];
    const payload = Buffer.from(JSON.stringify({ t: 22 }));
    handler(deviceTopic('sensor.a', 'state/partial'), payload, { cmd: 'publish', retain: false, payload });
    expect(plugin.whole).toEqual([]);
    expect(plugin.parts).toEqual([['sensor.a', { t: 22 }]]);
    plugin.unsubscribeState('sensor.a');
    expect(mockClient.unsubscribe).toHaveBeenCalledWith(deviceTopic('sensor.a', 'state/partial'));
  });
});
