'use strict';

// Connection health: the duplicate-id guard, the heartbeat's identity fields,
// replaced connections and their notice, a refused login, dropped commands,
// and cmd/result. mqtt is mocked, as in plugin.test.js.

jest.mock('mqtt');

const mqtt = require('mqtt');
const { PluginBase, DuplicatePluginError, INSTANCE_ID, deviceTopic } = require('../index');
const { PluginNotices } = require('../lib/notices');
const connection = require('../lib/connection');

class Plugin extends PluginBase {
  constructor(id = 'plugin.conn_test', brokerPort = 1883) {
    super({ pluginId: id, brokerPort });
    this.fail = null;
    this.commands = [];
  }

  onCommand(deviceId, payload) {
    if (this.fail === 'throw') throw new Error('boom');
    if (this.fail === 'reject') return Promise.reject(new Error('boom'));
    this.commands.push([deviceId, payload]);
    return undefined;
  }
}

let mockClient;
const handler = (event) => mockClient.on.mock.calls.find(([e]) => e === event)[1];
const heartbeat = () => JSON.parse(mockClient.publish.mock.calls
  .filter(([t]) => t.endsWith('/heartbeat')).pop()[1]);

beforeEach(() => {
  mockClient = {
    on: jest.fn(),
    subscribe: jest.fn(),
    unsubscribe: jest.fn(),
    publish: jest.fn(),
    end: jest.fn((force, opts, cb) => cb()),
    options: { reconnectPeriod: 1000 },
  };
  mqtt.connect.mockReturnValue(mockClient);
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.clearAllMocks();
  connection.liveIds.clear();
});

class Clock {
  constructor() { this.t = 1_000_000; }

  now() { return this.t; }
}

// ── one connection per id ─────────────────────────────────────────────────

describe('one connection per id', () => {
  test('run() twice on one plugin does not create a second client', () => {
    const p = new Plugin();
    p.run();
    expect(() => p.run()).toThrow(DuplicatePluginError);
    expect(mqtt.connect).toHaveBeenCalledTimes(1);
  });

  test('another plugin with the same id is refused until the first stops', async () => {
    const first = new Plugin();
    first.run();
    expect(() => new Plugin().run()).toThrow(/already connected to the broker at 127\.0\.0\.1:1883 from this process/);
    // A different id is fine.
    new Plugin('plugin.other').run();
    await first.stop();
    expect(() => new Plugin().run()).not.toThrow();
  });

  test('the claim is per broker: one id on two brokers runs in parallel', async () => {
    const a = new Plugin('plugin.conn_test', 41883);
    const b = new Plugin('plugin.conn_test', 41884);
    a.run();
    expect(() => b.run()).not.toThrow();
    expect(connection.liveIds).toEqual(new Set([
      'plugin.conn_test@127.0.0.1:41883',
      'plugin.conn_test@127.0.0.1:41884',
    ]));
    await a.stop();
    expect(connection.liveIds).toEqual(new Set(['plugin.conn_test@127.0.0.1:41884']));
    await b.stop();
    expect(connection.liveIds.size).toBe(0);
  });

  test('a stopped plugin cannot run again, and holds no id', async () => {
    const p = new Plugin();
    p.run();
    await p.stop();
    expect(() => p.run()).toThrow(/create a new instance/);
    expect(mqtt.connect).toHaveBeenCalledTimes(1);
    expect(connection.liveIds.size).toBe(0);
    expect(() => new Plugin().run()).not.toThrow();
  });

  test('stop() before run() frees nobody else\'s claim', async () => {
    const running = new Plugin();
    running.run();
    await new Plugin().stop();
    expect(() => new Plugin().run()).toThrow(DuplicatePluginError);
  });

  test('stop() resolves and frees the id when the graceful end never finishes', async () => {
    // What mqtt.js does with queued QoS 1 messages and no broker: the
    // graceful end waits for acknowledgements that never come.
    mockClient.end = jest.fn((force, opts, cb) => { if (force) cb(); });
    const p = new Plugin();
    p.run();
    await p.stop();
    expect(mockClient.end).toHaveBeenCalledTimes(2);
    expect(mockClient.end.mock.calls[1][0]).toBe(true);
    expect(connection.liveIds.size).toBe(0);
    expect(() => new Plugin().run()).not.toThrow();
  });

  test('a refused login keeps retrying', () => {
    new Plugin().run();
    expect(mqtt.connect.mock.calls[0][1]).toMatchObject({
      reconnectOnConnackError: true,
      reconnectPeriod: 1000,
    });
  });
});

// ── heartbeat fields ─────────────────────────────────────────────────────

describe('the heartbeat says who this is', () => {
  test('instance, pid, connects, replaced, dropped and diagnostics', () => {
    const p = new Plugin();
    p.run();
    handler('connect')();
    handler('connect')();
    p.droppedCommand();
    p.setDiagnostic('last_poll', '2026-12-05T10:00:00Z');
    p.setDiagnostic('stream_up', true);
    p.setDiagnostic('stream_up', null); // removed
    p.enableManagement({ intervalSecs: 3600 });
    const hb = heartbeat();
    expect(hb.instance_id).toBe(INSTANCE_ID);
    expect(INSTANCE_ID).toMatch(/^[0-9a-f]{32}$/);
    expect(hb.pid).toBe(process.pid);
    expect(hb.connects).toBe(2);
    expect(hb.replaced).toBe(0);
    expect(hb.dropped_commands).toBe(1);
    expect(hb.diagnostics).toEqual({ last_poll: '2026-12-05T10:00:00Z' });
    p.stop();
  });

  test('empty diagnostics are left out, as the Rust SDK does', () => {
    const p = new Plugin();
    p.run();
    handler('connect')();
    p.enableManagement({ intervalSecs: 3600 });
    expect(heartbeat()).not.toHaveProperty('diagnostics');
    p.setDiagnostic('a', 1);
    p.setDiagnostic('a', null);
    p._publishHeartbeat();
    expect(heartbeat()).not.toHaveProperty('diagnostics');
    p.stop();
  });

  test('setDiagnostics replaces the whole object', () => {
    const p = new Plugin();
    p.setDiagnostic('a', 1);
    p.setDiagnostics({ b: { c: 2 } });
    expect(p.diagnostics).toEqual({ b: { c: 2 } });
  });
});

// ── replaced connections ─────────────────────────────────────────────────

describe('replaced connections', () => {
  test('a quick disconnect counts, a slow one and a failed attempt do not', () => {
    const clock = new Clock();
    const h = new connection.ConnectionHealth(new PluginNotices(), () => clock.now());
    h.connected();
    clock.t += 4900;
    expect(h.disconnected()).toBe(true);
    h.connected();
    clock.t += 60_000;
    expect(h.disconnected()).toBe(false);
    expect(h.disconnected()).toBe(false); // no CONNACK in between
    expect([h.connects, h.replaced]).toEqual([2, 1]);
  });

  test('more than three in five minutes raises the notice; five quiet minutes clear it', () => {
    const clock = new Clock();
    const notices = new PluginNotices();
    const h = new connection.ConnectionHealth(notices, () => clock.now());
    for (let i = 0; i < 4; i++) {
      h.connected();
      clock.t += 2000;
      h.disconnected();
      expect(notices.has('connection_replaced')).toBe(i === 3);
    }
    const [notice] = notices.snapshot();
    expect(notice.level).toBe('error');
    expect(notice.message).toMatch(/taking this plugin's place/);
    h.connected();
    clock.t += 299_000;
    h.tick();
    expect(notices.has('connection_replaced')).toBe(true);
    clock.t += 2000;
    h.tick();
    expect(notices.has('connection_replaced')).toBe(false);
  });

  test('replaced connections spread out do not raise it', () => {
    const clock = new Clock();
    const notices = new PluginNotices();
    const h = new connection.ConnectionHealth(notices, () => clock.now());
    for (let i = 0; i < 6; i++) {
      h.connected();
      clock.t += 1000;
      h.disconnected();
      clock.t += 100_000;
    }
    expect(h.replaced).toBe(6);
    expect(notices.has('connection_replaced')).toBe(false);
  });

  test('the notice is raised once while the condition holds', () => {
    const clock = new Clock();
    const notices = new PluginNotices();
    const raise = jest.spyOn(notices, 'raise');
    const h = new connection.ConnectionHealth(notices, () => clock.now());
    const replacedOnce = () => {
      h.connected();
      clock.t += 1000;
      h.disconnected();
    };
    for (let i = 0; i < 8; i++) replacedOnce();
    expect(raise.mock.calls.filter(([n]) => n.code === 'connection_replaced')).toHaveLength(1);
    expect(notices.has('connection_replaced')).toBe(true);
    clock.t += connection.QUIET_CLEAR_MS + 1;
    h.tick();
    expect(notices.has('connection_replaced')).toBe(false);
    for (let i = 0; i < 4; i++) replacedOnce();
    expect(raise.mock.calls.filter(([n]) => n.code === 'connection_replaced')).toHaveLength(2);
  });

  test('a disconnect we asked for is not replaced', () => {
    const h = new connection.ConnectionHealth(new PluginNotices());
    h.connected();
    expect(h.disconnected(true)).toBe(false);
    expect(h.replaced).toBe(0);
  });

  test('stopping right after connecting is not counted as replaced', async () => {
    const p = new Plugin();
    p.run();
    handler('connect')();
    await p.stop();
    handler('close')();
    expect(p.replaced).toBe(0);
  });

  test('connect and close events drive the counts', () => {
    const p = new Plugin();
    p.run();
    for (let i = 0; i < 4; i++) {
      handler('connect')();
      handler('close')();
    }
    expect([p.connects, p.replaced]).toEqual([4, 4]);
    expect(p.notices.has('connection_replaced')).toBe(true);
  });
});

// ── refused login ────────────────────────────────────────────────────────

describe('a refused login', () => {
  const refused = () => {
    const err = new Error('Connection refused: Bad username or password');
    err.name = 'ErrorWithReasonCode';
    err.code = 4;
    return err;
  };

  test('raises a notice and slows retries; a connect clears it and restores the pace', () => {
    const p = new Plugin();
    p.run();
    handler('error')(refused());
    expect(p.notices.has('login_refused')).toBe(true);
    expect(p.notices.snapshot()[0].level).toBe('error');
    expect(mockClient.options.reconnectPeriod).toBe(2000);
    handler('error')(refused());
    expect(mockClient.options.reconnectPeriod).toBe(4000);
    handler('connect')();
    expect(p.notices.has('login_refused')).toBe(false);
    expect(mockClient.options.reconnectPeriod).toBe(1000);
    // A new run of refusals starts again at 2 s.
    handler('error')(refused());
    expect(mockClient.options.reconnectPeriod).toBe(2000);
  });

  test('backs off like the Rust SDK: 2 s doubling to a minute, reset by a connect', () => {
    const h = new connection.ConnectionHealth(new PluginNotices());
    const waits = Array.from({ length: 8 }, () => h.loginRefused('x') / 1000);
    expect(waits).toEqual([2, 4, 8, 16, 32, 60, 60, 60]);
    h.connected();
    expect(h.loginRefused('x')).toBe(2000);
  });

  test('a broker that is merely down retries at the usual pace after a refusal', () => {
    const p = new Plugin();
    p.run();
    for (let i = 0; i < 6; i++) handler('error')(refused());
    expect(mockClient.options.reconnectPeriod).toBe(60000);
    handler('error')(new Error('connect ECONNREFUSED 127.0.0.1:1883'));
    expect(mockClient.options.reconnectPeriod).toBe(1000);
  });

  test('other errors are not a refused login', () => {
    const p = new Plugin();
    p.run();
    handler('error')(new Error('connect ECONNREFUSED'));
    expect(p.notices.has('login_refused')).toBe(false);
    expect(mockClient.options.reconnectPeriod).toBe(1000);
  });
});

// ── dropped commands ─────────────────────────────────────────────────────

describe('dropped commands', () => {
  const send = (id) => handler('message')(deviceTopic(id, 'cmd'), Buffer.from('{"on":true}'));

  test('a throwing or rejecting onCommand is counted and does not escape', async () => {
    const p = new Plugin();
    p.run();
    p.registerDeviceTyped('light.01', 'One', 'light');
    p.fail = 'throw';
    expect(() => send('light.01')).not.toThrow();
    p.fail = 'reject';
    send('light.01');
    await new Promise((r) => setImmediate(r));
    expect(p.droppedCommands).toBe(2);
    p.fail = null;
    send('light.01');
    expect(p.commands).toHaveLength(1);
    expect(p.droppedCommand()).toBe(3);
  });
});

// ── cmd/result ───────────────────────────────────────────────────────────

describe('publishCommandResult', () => {
  test('publishes ok, and code and message when given, QoS 1 not retained', () => {
    const p = new Plugin();
    p.run();
    p.publishCommandResult('light.01', true);
    p.publishCommandResult('light.01', false, { code: 'unreachable', message: 'The bridge did not answer.' });
    const calls = mockClient.publish.mock.calls.filter(([t]) => t.endsWith('/cmd/result'));
    expect(calls[0][0]).toBe('homecore/devices/light/01/cmd/result');
    expect(JSON.parse(calls[0][1])).toEqual({ ok: true });
    expect(calls[0][2]).toEqual({ qos: 1, retain: false });
    expect(JSON.parse(calls[1][1])).toEqual({
      ok: false, code: 'unreachable', message: 'The bridge did not answer.',
    });
  });

  test('null or missing options are fine', () => {
    const p = new Plugin();
    p.run();
    expect(() => p.publishCommandResult('light.01', true, null)).not.toThrow();
    expect(() => p.publishCommandResult('light.01', false, undefined)).not.toThrow();
    const calls = mockClient.publish.mock.calls.filter(([t]) => t.endsWith('/cmd/result'));
    expect(calls.map(([, body]) => JSON.parse(body))).toEqual([{ ok: true }, { ok: false }]);
  });
  test('gives a command without homeCore\'s own keys', () => {
    const { commandFields, COMMAND_METADATA_KEYS } = require('../index');
    const cmd = { on: true, brightness_pct: 40, _hc: { command_id: 'c-1' }, correlation_id: 'r-1' };
    expect(commandFields(cmd)).toEqual({ on: true, brightness_pct: 40 });
    expect(cmd).toHaveProperty('_hc');
    expect(commandFields(null)).toEqual({});
    expect(commandFields([1])).toEqual({});
    expect(COMMAND_METADATA_KEYS).toEqual(['_hc', 'correlation_id']);
  });
  test('names the command it answers', () => {
    const { commandId } = require('../index');
    const p = new Plugin();
    p.run();
    const cmd = { on: true, _hc: { command_id: 'c-1' } };
    expect(commandId(cmd)).toBe('c-1');
    expect(commandId({ on: true })).toBeNull();
    p.publishCommandResult('light.01', true, { command: cmd });
    p.publishCommandResult('light.01', false, { code: 'busy', commandId: 'c-2' });
    p.publishStatePartialForCommand('light.01', { on: true }, cmd);
    const results = mockClient.publish.mock.calls.filter(([t]) => t.endsWith('/cmd/result'));
    expect(results.map(([, body]) => JSON.parse(body))).toEqual([
      { ok: true, command_id: 'c-1' },
      { ok: false, code: 'busy', command_id: 'c-2' },
    ]);
    const partial = mockClient.publish.mock.calls.find(([t]) => t.endsWith('/state/partial'));
    expect(JSON.parse(partial[1])._hc.command_id).toBe('c-1');
  });
});
