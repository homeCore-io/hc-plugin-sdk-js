'use strict';

// A message larger than homeCore's broker accepts is refused, not sent: the
// broker hangs up on the client that sends one, and mqtt.js sends it again
// first thing on every reconnect. Every publish path goes through the check;
// the heartbeat, management answers, stream events and forwarded log lines
// send something smaller instead. Also the Last Will the plugin connects
// with. mqtt is mocked, as in plugin.test.js.

jest.mock('mqtt');

const mqtt = require('mqtt');
const {
  PluginBase, PluginNotice, Capabilities, Action, StreamContext, MAX_PUBLISH_BYTES,
} = require('../index');
const unsent = require('../lib/unsent');

class Plugin extends PluginBase {
  constructor() {
    super({ pluginId: 'plugin.test' });
  }

  onCommand() {}

  onAction(action, params, ctx) {
    if (action === 'big') return { blob: 'x'.repeat(MAX_PUBLISH_BYTES) };
    if (action === 'big_event') ctx.itemAdd({ blob: 'x'.repeat(MAX_PUBLISH_BYTES) });
    if (action === 'long_failure') throw new Error('é'.repeat(MAX_PUBLISH_BYTES));
    return null;
  }
}

let mockClient;
let plugin;

const published = (suffix) => mockClient.publish.mock.calls.filter(([t]) => t.endsWith(suffix));
const errors = () => console.error.mock.calls.map(([m]) => String(m));
const settle = async () => {
  await new Promise((r) => setImmediate(r));
  await new Promise((r) => setImmediate(r));
};
const manage = (body) => {
  const handler = mockClient.on.mock.calls.find(([e]) => e === 'message')[1];
  handler('homecore/plugins/plugin.test/manage/cmd', Buffer.from(JSON.stringify(body)));
};

beforeEach(() => {
  mockClient = {
    on: jest.fn(), subscribe: jest.fn(), unsubscribe: jest.fn(), publish: jest.fn(),
  };
  mqtt.connect.mockReturnValue(mockClient);
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'info').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
  plugin = new Plugin();
  plugin.run();
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  require('../lib/connection').liveIds.clear();
});

test('the plugin connects with a Last Will saying it is offline', () => {
  const opts = mqtt.connect.mock.calls[0][1];
  // The same message stop() publishes.
  expect(opts.will).toEqual({
    topic: 'homecore/plugins/plugin.test/status',
    payload: 'offline',
    qos: 1,
    retain: true,
  });
  expect(opts.outgoingStore).toBeInstanceOf(unsent.HeldStore);
});

test('the limit is the broker\'s, counted with the topic and the packet\'s own bytes', () => {
  expect(MAX_PUBLISH_BYTES).toBe(256 * 1024);
  const topic = 'homecore/devices/test/a/state';
  const room = MAX_PUBLISH_BYTES - topic.length - 9;
  expect(unsent.fits(topic, 'x'.repeat(room), 1)).toBe(true);
  expect(unsent.fits(topic, 'x'.repeat(room + 1), 1)).toBe(false);
  // Bytes, not characters.
  expect(unsent.fits(topic, 'é'.repeat(room / 2 + 1), 1)).toBe(false);
  expect(unsent.fits(topic, Buffer.alloc(room + 1), 1)).toBe(false);
  // QoS 0 has no packet id.
  expect(unsent.fits(topic, 'x'.repeat(room + 2), 0)).toBe(true);
});

test('a device report too large for the broker is refused and said, and the next one goes', () => {
  plugin.publishState('test.a', { blob: 'x'.repeat(MAX_PUBLISH_BYTES) });
  expect(published('/test/a/state')).toHaveLength(0);
  expect(errors().some((m) => /^\[plugin\.test\] Not sending a message of \d+ bytes on homecore\/devices\/test\/a\/state: homeCore's broker accepts at most 262144/.test(m))).toBe(true);
  plugin.publishState('test.a', { on: true });
  expect(published('/test/a/state')).toHaveLength(1);
});

test.each([
  ['a partial report', (p, big) => p.publishStatePartial('test.a', { blob: big }), '/state/partial'],
  ['a schema', (p, big) => p.registerDeviceSchema('test.a', { blob: big }), '/schema'],
  ['an event', (p, big) => p.publishEvent('thing_happened', { blob: big }), '/thing_happened'],
  ['alerts', (p, big) => p.setPluginAlerts([{ id: 'a', kind: 'k', message: big }]), '/alerts'],
  ['a command result', (p, big) => p.publishCommandResult('test.a', false, { message: big }), '/cmd/result'],
])('%s too large for the broker is not sent', (_name, publish, suffix) => {
  let threw = null;
  try {
    publish(plugin, 'x'.repeat(MAX_PUBLISH_BYTES));
  } catch (err) {
    threw = err;
  }
  // Either refused by the method's own checks, or by the size check: never sent.
  expect(mockClient.publish.mock.calls.filter(([t]) => t.endsWith(suffix))).toHaveLength(0);
  if (!threw) expect(errors().some((m) => m.includes('Not sending a message of'))).toBe(true);
});

// The publish methods do not throw on a message too large (they never did);
// they say whether it was handed to the MQTT client.
const sends = [
  ['publishState', (p, v) => p.publishState('test.a', { v })],
  ['publishStatePartial', (p, v) => p.publishStatePartial('test.a', { v })],
  ['publishStateForCommand', (p, v) => p.publishStateForCommand('test.a', { v }, {})],
  ['publishStatePartialForCommand', (p, v) => p.publishStatePartialForCommand('test.a', { v }, {})],
  ['registerDevice', (p, v) => p.registerDevice('test.a', 'A', { v })],
  ['registerDeviceTyped', (p, v) => p.registerDeviceTyped('test.a', v, 'light')],
  ['registerDeviceFull', (p, v) => p.registerDeviceFull('test.a', v)],
  ['registerDeviceSchema', (p, v) => p.registerDeviceSchema('test.a', { v })],
  ['publishEvent', (p, v) => p.publishEvent('thing_happened', { v })],
  ['publishCommandResult', (p, v) => p.publishCommandResult('test.a', false, { message: v })],
  ['setAlerts', (p, v) => p.setAlerts('test.a', [{ topic: 'k', reason: v }])],
  ['setPluginAlerts', (p, v) => p.setPluginAlerts([{ topic: 'k', reason: v }])],
];

test.each(sends)('%s returns true when sent, false when too large, and does not throw', (_name, send) => {
  expect(send(plugin, 'small')).toBe(true);
  const before = mockClient.publish.mock.calls.length;
  expect(send(plugin, 'x'.repeat(MAX_PUBLISH_BYTES))).toBe(false);
  expect(mockClient.publish.mock.calls.length).toBe(before);
  expect(errors().some((m) => m.includes('Not sending a message of'))).toBe(true);
});

test('the fixed-size publishes return true, and false before run()', () => {
  expect(plugin.publishAvailability('test.a', true)).toBe(true);
  expect(plugin.publishPluginStatus('active')).toBe(true);
  plugin.registerDeviceTyped('test.a', 'A', 'light');
  expect(plugin.unregisterDevice('test.a')).toBe(true);

  const notRunning = new Plugin();
  expect(notRunning.publishState('test.a', { on: true })).toBe(false);
  expect(notRunning.publishAvailability('test.a', true)).toBe(false);
  expect(notRunning.unregisterDevice('test.a')).toBe(false);
  expect(console.warn.mock.calls.some(([m]) => String(m).includes('publish called before run()'))).toBe(true);
});

test('a heartbeat is not made while the client says it has no connection', () => {
  plugin.enableManagement({ intervalSecs: 3600 });
  expect(published('/heartbeat')).toHaveLength(1);
  mockClient.connected = false;
  plugin._publishHeartbeat();
  plugin.notices.raise(new PluginNotice({ id: 'n', severity: 'warning', message: 'm' }));
  expect(published('/heartbeat')).toHaveLength(1);
  mockClient.connected = true;
  plugin._publishHeartbeat();
  expect(published('/heartbeat')).toHaveLength(2);
});

test('a heartbeat follows every connect once management is on, also when onConnect throws', () => {
  const connect = mockClient.on.mock.calls.find(([e]) => e === 'connect')[1];
  connect();
  expect(published('/heartbeat')).toHaveLength(0); // management is off
  plugin.enableManagement({ intervalSecs: 3600 });
  expect(published('/heartbeat')).toHaveLength(1);
  connect(); // a reconnect; this plugin's onConnect does nothing
  expect(published('/heartbeat')).toHaveLength(2);
  plugin.onConnect = () => { throw new Error('boom'); };
  // Caught and said, not thrown into mqtt.js: the connection stays up.
  const said = jest.spyOn(console, 'error').mockImplementation(() => {});
  expect(connect).not.toThrow();
  expect(said.mock.calls.some(([m]) => String(m).includes('onConnect failed'))).toBe(true);
  said.mockRestore();
  expect(published('/heartbeat')).toHaveLength(3);
});

test('a manifest too large for the broker is not sent', () => {
  plugin.enableManagement({
    intervalSecs: 3600,
    capabilities: new Capabilities([
      new Action({ id: 'a', label: 'A', description: 'x'.repeat(MAX_PUBLISH_BYTES) }),
    ]),
  });
  expect(published('/capabilities')).toHaveLength(0);
  expect(errors().some((m) => m.includes('homecore/plugins/plugin.test/capabilities'))).toBe(true);
});

test('a heartbeat too large with its notices goes out without them, said once', () => {
  plugin.enableManagement({ intervalSecs: 3600 });
  const beats = () => published('/heartbeat').map(([, p]) => JSON.parse(p));
  expect(beats().pop().notices).toEqual([]);

  plugin.notices.raise(PluginNotice.error('huge', 'x'.repeat(MAX_PUBLISH_BYTES)));
  let last = published('/heartbeat').pop();
  expect(unsent.fits(last[0], last[1], 1)).toBe(true);
  expect(JSON.parse(last[1]).notices).toEqual([]);
  expect(JSON.parse(last[1]).instance_id).toBeDefined();
  const said = () => errors().filter((m) => m.includes('Not sending a heartbeat of')).length;
  expect(said()).toBe(1);

  plugin._publishHeartbeat();
  expect(JSON.parse(published('/heartbeat').pop()[1]).notices).toEqual([]);
  expect(said()).toBe(1);

  plugin.notices.clear('huge');
  plugin.notices.raise(PluginNotice.warning('small', 'fits'));
  last = JSON.parse(published('/heartbeat').pop()[1]);
  expect(last.notices.map((n) => n.code)).toEqual(['small']);
  expect(console.info.mock.calls.some(([m]) => String(m).includes('fit in a message again'))).toBe(true);
});

test('a management answer too large for the broker becomes an error for whoever asked', async () => {
  plugin.enableManagement({
    intervalSecs: 3600,
    capabilities: new Capabilities([new Action({ id: 'big', label: 'Big' })]),
  });
  manage({ action: 'big', request_id: 'r-7' });
  await settle();
  const answers = published('/manage/response').map(([, p]) => JSON.parse(p));
  expect(answers).toHaveLength(1);
  expect(answers[0].request_id).toBe('r-7');
  expect(answers[0].status).toBe('error');
  expect(answers[0].error).toMatch(/^the plugin's answer is \d+ bytes, more than homeCore's broker accepts \(262144\); it was not sent$/);
  expect(errors().some((m) => m.includes('homecore/plugins/plugin.test/manage/response'))).toBe(true);
});

describe('streams', () => {
  beforeEach(() => {
    plugin.enableManagement({
      intervalSecs: 3600,
      capabilities: new Capabilities([
        new Action({ id: 'big_event', label: 'Big event', stream: true }),
        new Action({ id: 'long_failure', label: 'Long failure', stream: true }),
      ]),
    });
  });

  const events = () => mockClient.publish.mock.calls
    .filter(([t]) => t.includes('/commands/'));

  test('an event too large for the broker is an error to the action, and the stream still ends', async () => {
    manage({ action: 'big_event', request_id: 'r1' });
    await settle();
    for (const [topic, payload] of events()) expect(unsent.fits(topic, payload, 1)).toBe(true);
    const sent = events().filter(([, p]) => p !== '').map(([, p]) => JSON.parse(p));
    expect(sent).toHaveLength(1);
    expect(sent[0].stage).toBe('error');
    expect(sent[0].message).toMatch(/^plugin action failed: homecore\/plugins\/plugin\.test\/commands\/r1\/events: \d+ bytes is more than homeCore's broker accepts \(262144\)$/);
    // The retained frame is cleared as for any stream.
    expect(events().pop()[1]).toBe('');
  });

  test('a terminal event too large does not count as sent', () => {
    const ctx = new StreamContext(plugin, 'r2', 'big_event');
    expect(() => ctx.complete({ blob: 'x'.repeat(MAX_PUBLISH_BYTES) })).toThrow(/more than homeCore's broker accepts/);
    // Not terminated: a smaller one still goes.
    ctx.complete({ ok: true });
    expect(JSON.parse(events().pop()[1]).stage).toBe('complete');
  });

  test('a closing error too long for the broker is cut', async () => {
    manage({ action: 'long_failure', request_id: 'r3' });
    await settle();
    const sent = events().filter(([, p]) => p !== '');
    expect(sent).toHaveLength(1);
    expect(unsent.fits(sent[0][0], sent[0][1], 1)).toBe(true);
    const event = JSON.parse(sent[0][1]);
    expect(event.stage).toBe('error');
    expect(event.message.startsWith('plugin action failed: ééé')).toBe(true);
    expect(event.message).toMatch(/… \(cut: the whole message was \d+ bytes, more than homeCore's broker accepts\)$/);
  });
});

describe('forwarded log lines', () => {
  beforeEach(() => plugin.enableLogForwarding('info'));

  test('a line too large for the broker is cut, with a note of its size', () => {
    plugin.logInfo('ü'.repeat(MAX_PUBLISH_BYTES), { body: 'x'.repeat(1000) });
    const [topic, payload, opts] = published('/logs').pop();
    expect(opts).toEqual({ qos: 0 });
    expect(unsent.fits(topic, payload, 0)).toBe(true);
    const line = JSON.parse(payload);
    expect(line.level).toBe('INFO');
    expect(line.fields).toBeNull();
    expect(line.message.startsWith('ü'.repeat(4000))).toBe(true);
    expect(line.message).toMatch(/… \(cut: this log line was \d+ bytes, more than the 262144 homeCore's broker accepts; the plugin's own output has all of it\)$/);
  });

  test('a line that fits goes as it is', () => {
    plugin.logInfo('hello', { a: 1 });
    expect(JSON.parse(published('/logs').pop()[1])).toMatchObject({ message: 'hello', fields: { a: 1 } });
  });

  test('lines are not kept for later while there is no connection', () => {
    mockClient.connected = false;
    plugin.logInfo('nobody hears this');
    expect(published('/logs')).toHaveLength(0);
    mockClient.connected = true;
    plugin.logInfo('heard');
    expect(published('/logs')).toHaveLength(1);
  });
});

describe('leftovers', () => {
  test('an alert list too large is not held for the next connection', () => {
    const { PluginBase } = require('../index.js');
    const p = new PluginBase({ pluginId: 'plugin.t' });
    const sent = [];
    p._client = { publish: (t) => sent.push(t), connected: true };
    jest.spyOn(console, 'error').mockImplementation(() => {});
    const big = [{ id: 'a', message: 'x'.repeat(300 * 1024) }];
    expect(p.setPluginAlerts(big)).toBe(false);
    expect(p._alerts.size).toBe(0);
    expect(p.setPluginAlerts([{ id: 'a', message: 'small' }])).toBe(true);
    expect(p._alerts.size).toBe(1);
    console.error.mockRestore();
  });
});
