'use strict';

// What a failed connection left unsent goes out on the next one: in order,
// before anything newer, the latest only of a retained topic, and within
// limits. And the Last Will, as the broker receives it.
//
// The first half drives HeldStore with packets. The second runs the real
// mqtt.js against a small in-process broker that can withhold its
// acknowledgements and hang up on a topic, because the store only does its
// job if mqtt.js uses it the way lib/unsent.js says it does.

const net = require('net');
const mqtt = require('mqtt');
const { PluginBase } = require('../index');
const connection = require('../lib/connection');
const {
  HeldStore, NotSentAgain, MAX_HELD, MAX_SENDS,
} = require('../lib/unsent');

beforeEach(() => {
  jest.spyOn(console, 'log').mockImplementation(() => {});
  jest.spyOn(console, 'warn').mockImplementation(() => {});
  jest.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

const said = (level) => console[level].mock.calls.map(([m]) => String(m));

// ── the store, with packets ───────────────────────────────────────────────

describe('HeldStore', () => {
  let nextId;
  let dropped;
  let store;

  beforeEach(() => {
    nextId = 1;
    dropped = [];
    store = new HeldStore('plugin.test', (packet, err) => dropped.push([packet.payload, err]));
  });

  const publish = (topic, payload, { retain = false, sent = false } = {}) => {
    const packet = {
      cmd: 'publish', topic, payload, qos: 1, retain, dup: sent, messageId: nextId++,
    };
    store.put(packet);
    return packet;
  };

  /** A new connection: everything the store hands over, as mqtt.js reads it. */
  const connect = () => {
    const stream = store.createStream();
    const out = [];
    for (let p = stream.read(1); p; p = stream.read(1)) out.push(p);
    stream.destroy();
    return out;
  };
  const payloads = (packets) => packets.map((p) => p.payload);
  const ack = (packet) => store.del(packet, () => {});

  test('what was sent and not acknowledged, then what was made with no connection, oldest first', () => {
    publish('homecore/devices/hue/a/cmd/result', 'sent 1', { sent: true });
    publish('homecore/devices/hue/a/state/partial', 'sent 2', { sent: true });
    publish('homecore/devices/hue/a/state/partial', 'queued 1');
    publish('homecore/plugins/plugin.test/events/x', 'queued 2');
    expect(payloads(connect())).toEqual(['sent 1', 'sent 2', 'queued 1', 'queued 2']);
    expect(dropped).toEqual([]);
    expect(said('warn').some((m) => m.startsWith('[plugin.test] Connected with 4 message(s) not sent or not acknowledged before'))).toBe(true);
  });

  test('an acknowledged message is gone, and a quiet connect says nothing', () => {
    const a = publish('t/a', 'a', { sent: true });
    ack(a);
    expect(connect()).toEqual([]);
    expect(said('warn')).toEqual([]);
    let err;
    store.del(a, (e) => { err = e; });
    expect(err).toBeInstanceOf(Error);
  });

  test('a retained topic keeps its latest message only, in the latest one\'s place', () => {
    publish('homecore/devices/hue/a/state', 'old', { retain: true, sent: true });
    publish('homecore/devices/hue/a/cmd/result', 'result');
    publish('homecore/devices/hue/a/state', 'older', { retain: true });
    publish('homecore/devices/hue/b/state', 'other device', { retain: true });
    publish('homecore/devices/hue/a/state', 'latest', { retain: true });
    // Not retained: every one of these is wanted.
    publish('homecore/devices/hue/a/state/partial', 'p1');
    publish('homecore/devices/hue/a/state/partial', 'p2');
    expect(payloads(connect())).toEqual(['result', 'other device', 'latest', 'p1', 'p2']);
    expect(dropped.map(([p]) => p).sort()).toEqual(['old', 'older']);
    expect(dropped[0][1]).toBeInstanceOf(NotSentAgain);
    // Replaced, not lost: no error.
    expect(said('error')).toEqual([]);
  });

  test(`a message ${MAX_SENDS} failed connections were sent is given up; the ones behind it are not`, () => {
    // All three on the wire when the first connection failed.
    publish('t/poison', 'poison', { sent: true });
    publish('t/behind', 'behind', { sent: true });
    publish('t/behind', 'behind too', { sent: true });
    for (let failed = 2; failed <= MAX_SENDS; failed++) {
      // mqtt.js sends the first again and waits for its acknowledgement,
      // which never comes: the connection fails with only it on the wire.
      const stream = store.createStream();
      expect(stream.read(1).payload).toBe('poison');
      stream.destroy();
      expect(dropped).toEqual([]);
    }
    expect(payloads(connect())).toEqual(['behind', 'behind too']);
    expect(dropped.map(([p]) => p)).toEqual(['poison']);
    expect(said('error').some((m) => m.startsWith(`[plugin.test] Dropped a message on t/poison (6 bytes): ${MAX_SENDS} connections in a row failed with it sent and not acknowledged`))).toBe(true);
  });

  test('a message made with no connection is not counted until it is sent', () => {
    const queued = publish('t/a', 'queued');
    for (let i = 0; i < MAX_SENDS + 2; i++) {
      // Connections that fail before mqtt.js reads anything.
      store.createStream().destroy();
    }
    expect(payloads(connect())).toEqual(['queued']);
    // mqtt.js stores it again, marked as sent, as it writes it.
    store.put({ ...queued, dup: true });
    expect(payloads(connect())).toEqual(['queued']);
    expect(dropped).toEqual([]);
  });

  test(`no more than ${MAX_HELD} are held: reports the broker does not keep go first, then the oldest`, () => {
    publish('homecore/devices/hue/kept/state', 'kept', { retain: true });
    for (let i = 0; i < MAX_HELD + 9; i++) publish('homecore/devices/hue/a/state/partial', `p${i}`);
    expect(store.size).toBe(MAX_HELD);
    const out = payloads(connect());
    expect(out).toHaveLength(MAX_HELD);
    expect(out[0]).toBe('kept');
    expect(out[1]).toBe('p10');
    expect(out[out.length - 1]).toBe(`p${MAX_HELD + 8}`);
    expect(dropped.map(([p]) => p)).toEqual(['p0', 'p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7', 'p8', 'p9']);
    // Said once when the limit is reached, and the count on connecting.
    expect(said('error').filter((m) => m.includes(`More than ${MAX_HELD} messages are held`))).toHaveLength(1);
    expect(said('warn').some((m) => m.includes(`10 dropped over the limit of ${MAX_HELD}`))).toBe(true);

    // All retained: the oldest goes.
    dropped.length = 0;
    const all = new HeldStore('plugin.test', (packet) => dropped.push(packet.payload));
    store = all;
    for (let i = 0; i < MAX_HELD + 2; i++) publish(`homecore/devices/hue/d${i}/state`, `s${i}`, { retain: true });
    expect(all.size).toBe(MAX_HELD);
    expect(dropped).toEqual(['s0', 's1']);
  });

  test('what is in flight on a working connection is never touched', () => {
    for (let i = 0; i < MAX_HELD + 50; i++) {
      publish('homecore/devices/hue/a/state', `s${i}`, { retain: true, sent: true });
    }
    expect(store.size).toBe(MAX_HELD + 50);
    expect(dropped).toEqual([]);
  });

  test('a topic that is not held is not sent again, sent before or made with no connection', () => {
    store = new HeldStore(
      'plugin.test',
      (packet, err) => dropped.push([packet.payload, err]),
      (topic) => topic.endsWith('/heartbeat'),
    );
    publish('homecore/plugins/plugin.test/heartbeat', 'beat sent', { sent: true });
    publish('t/a', 'a', { sent: true });
    publish('homecore/plugins/plugin.test/heartbeat', 'beat queued');
    publish('t/a', 'b');
    expect(payloads(connect())).toEqual(['a', 'b']);
    expect(dropped.map(([payload]) => payload).sort()).toEqual(['beat queued', 'beat sent']);
    expect(dropped.every(([, err]) => err instanceof NotSentAgain)).toBe(true);
    // Nothing went wrong, so nothing is said about them but the count sent.
    expect(said('error')).toEqual([]);
    expect(said('warn').some((m) => m.startsWith('[plugin.test] Connected with 2 message(s)'))).toBe(true);
  });

  test('a packet id that comes round again replaces what it held, and says so', () => {
    publish('t/a', 'first');
    nextId = 1;
    publish('t/b', 'second');
    expect(payloads(connect())).toEqual(['second']);
    expect(dropped.map(([p]) => p)).toEqual(['first']);
    expect(said('error').some((m) => m.includes('its packet id is in use again'))).toBe(true);
  });
});

// ── against a broker ──────────────────────────────────────────────────────

/**
 * Just enough of an MQTT 3.1.1 broker: accepts every login and records its
 * Last Will, records every PUBLISH with the connection it came on,
 * acknowledges QoS 1 publishes unless `ack` is off, hangs up on a publish to
 * `hangUpOn`, and accepts every subscription.
 */
class TinyBroker {
  constructor() {
    this.ack = true;
    this.hangUpOn = null;
    this.connections = 0;
    this.wills = [];
    /** @type {{conn: number, topic: string, payload: string, retain: boolean}[]} */
    this.publishes = [];
    this.sockets = new Set();
    this.server = net.createServer((socket) => this._serve(socket));
  }

  listen() {
    return new Promise((resolve) => this.server.listen(0, '127.0.0.1', () => {
      this.port = this.server.address().port;
      resolve();
    }));
  }

  /** Drop every connection, as a network failure would. */
  dropAll() {
    for (const s of this.sockets) s.destroy();
  }

  close() {
    this.dropAll();
    return new Promise((resolve) => this.server.close(resolve));
  }

  /** The payloads received on connection `conn`, in order, on topics ending `suffix`. */
  on(conn, suffix = '') {
    return this.publishes
      .filter((p) => p.conn === conn && p.topic.endsWith(suffix))
      .map((p) => p.payload);
  }

  _serve(socket) {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
    let conn = 0;
    let buf = Buffer.alloc(0);
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        let len = 0;
        let mult = 1;
        let i = 1;
        for (;;) {
          if (i >= buf.length) return;
          const b = buf[i++];
          len += (b & 0x7f) * mult;
          mult *= 128;
          if (!(b & 0x80)) break;
        }
        if (buf.length < i + len) return;
        const header = buf[0];
        const body = buf.subarray(i, i + len);
        buf = buf.subarray(i + len);
        if (header >> 4 === 1) conn = ++this.connections;
        this._packet(socket, conn, header, body);
      }
    });
  }

  _packet(socket, conn, header, body) {
    const type = header >> 4;
    const text = (at) => {
      const n = body.readUInt16BE(at);
      return [body.subarray(at + 2, at + 2 + n).toString(), at + 2 + n];
    };
    if (type === 1) { // CONNECT: protocol name, level, flags, keep alive, client id, will
      let [, at] = text(0);
      const flags = body[at + 1];
      at += 4;
      [, at] = text(at);
      if (flags & 0x04) {
        const [topic, afterTopic] = text(at);
        const [payload] = text(afterTopic);
        this.wills.push({
          topic, payload, qos: (flags >> 3) & 3, retain: Boolean(flags & 0x20),
        });
      } else {
        this.wills.push(null);
      }
      socket.write(Buffer.from([0x20, 0x02, 0x00, 0x00]));
    } else if (type === 3) { // PUBLISH
      const qos = (header >> 1) & 3;
      const [topic, at] = text(0);
      const payload = body.subarray(at + (qos > 0 ? 2 : 0)).toString();
      this.publishes.push({
        conn, topic, payload, retain: Boolean(header & 1),
      });
      if (this.hangUpOn && topic === this.hangUpOn) {
        socket.destroy();
      } else if (qos === 1 && this.ack) {
        socket.write(Buffer.concat([Buffer.from([0x40, 0x02]), body.subarray(at, at + 2)]));
      }
    } else if (type === 8) { // SUBSCRIBE: grant each topic the QoS it asked for
      const codes = [];
      let at = 2;
      while (at < body.length) {
        const n = body.readUInt16BE(at);
        codes.push(body[at + 2 + n]);
        at += 3 + n;
      }
      socket.write(Buffer.concat([
        Buffer.from([0x90, 2 + codes.length]), body.subarray(0, 2), Buffer.from(codes),
      ]));
    } else if (type === 12) { // PINGREQ
      socket.write(Buffer.from([0xd0, 0x00]));
    }
  }
}

/** Resolve once `check()` holds, polling; fail after eight seconds. */
async function until(check, what) {
  const deadline = Date.now() + 8000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}

class Plugin extends PluginBase {
  constructor(port) {
    super({ pluginId: 'plugin.unsent', brokerPort: port });
  }

  onCommand() {}
}

describe('against a broker', () => {
  let broker;
  let plugin;

  beforeEach(async () => {
    broker = new TinyBroker();
    await broker.listen();
    plugin = null;
  });

  afterEach(async () => {
    if (plugin) await plugin.stop();
    await broker.close();
    connection.liveIds.clear();
  });

  const start = async () => {
    plugin = new Plugin(broker.port);
    plugin.run();
    await until(() => plugin.connects === 1, 'the first connect');
  };
  const result = (text) => plugin.publishCommandResult('unsent.a', true, { message: text });
  const results = (conn) => broker.on(conn, '/cmd/result').map((p) => JSON.parse(p).message);
  const offline = () => until(() => plugin._client.connected === false, 'the client to notice');

  test('the broker is left a Last Will: offline on the status topic, QoS 1, retained', async () => {
    await start();
    expect(broker.wills).toEqual([{
      topic: 'homecore/plugins/plugin.unsent/status',
      payload: 'offline',
      qos: 1,
      retain: true,
    }]);
    // The same message a proper stop publishes.
    await plugin.stop();
    plugin = null;
    expect(broker.publishes.filter((p) => p.topic.endsWith('/status')).pop()).toMatchObject({
      topic: 'homecore/plugins/plugin.unsent/status', payload: 'offline', retain: true,
    });
  });

  // What lib/unsent.js builds on: mqtt.js itself, with its own store and a
  // new session each time, sends again what the last connection left.
  test('mqtt.js sends unacknowledged and queued QoS 1 publishes again on a new session', async () => {
    broker.ack = false;
    const client = mqtt.connect(`mqtt://127.0.0.1:${broker.port}`, {
      clientId: 'plain', clean: true, reconnectPeriod: 50,
    });
    try {
      await until(() => client.connected, 'the connect');
      client.publish('t/a', 'sent, not acknowledged', { qos: 1 });
      await until(() => broker.on(1).length === 1, 'the publish');
      broker.dropAll();
      await until(() => !client.connected, 'the client to notice');
      client.publish('t/a', 'made with no connection', { qos: 1 });
      broker.ack = true;
      await until(() => broker.on(2).length === 2, 'both on the next connection');
      expect(broker.on(2)).toEqual(['sent, not acknowledged', 'made with no connection']);
    } finally {
      await new Promise((r) => client.end(true, {}, r));
    }
  });

  test('what a failed connection left goes out on the next one, in order, before anything newer', async () => {
    await start();
    broker.ack = false;
    result('sent 1');
    result('sent 2');
    await until(() => results(1).length === 2, 'the first two');
    broker.dropAll();
    await offline();
    result('queued 1');
    result('queued 2');
    // Made while mqtt.js is still sending the held ones: goes after them.
    let made = false;
    plugin._client.on('packetsend', (packet) => {
      if (packet.cmd !== 'publish' || made) return;
      made = true;
      result('newer');
    });
    broker.ack = true;
    await until(() => results(2).length === 5, 'all five on the next connection');
    expect(results(2)).toEqual(['sent 1', 'sent 2', 'queued 1', 'queued 2', 'newer']);
    expect(said('warn').some((m) => m.startsWith('[plugin.unsent] Connected with 4 message(s) not sent or not acknowledged before'))).toBe(true);
    expect(plugin._client.outgoingStore.size).toBe(0);
  });

  test('a retained topic\'s older reports are not sent again, only its latest', async () => {
    await start();
    broker.dropAll();
    await offline();
    plugin.publishState('unsent.a', { n: 1 });
    result('between');
    plugin.publishState('unsent.a', { n: 2 });
    plugin.publishState('unsent.b', { n: 1 });
    plugin.publishState('unsent.a', { n: 3 });
    await until(() => broker.on(2, '/b/state').length === 1 && broker.on(2, '/a/state').length >= 1, 'the states');
    await until(() => plugin._client.outgoingStore.size === 0, 'every acknowledgement');
    expect(broker.on(2, '/a/state').map((p) => JSON.parse(p).n)).toEqual([3]);
    expect(broker.publishes.filter((p) => p.conn === 2 && /\/(state|result)$/.test(p.topic)).map((p) => p.topic.split('/').slice(3).join('/')))
      .toEqual(['a/cmd/result', 'b/state', 'a/state']);
    // No publish callback is left waiting on the two that were replaced.
    expect(Object.keys(plugin._client.outgoing)).toEqual([]);
    expect(said('error')).toEqual([]);
  });

  test('a publish mqtt.js hands back when the connection closes is made again', async () => {
    await start();
    broker.ack = false;
    result('held');
    await until(() => results(1).length === 1, 'the first');
    broker.dropAll();
    // On the second connection mqtt.js sends `held` again and waits for its
    // acknowledgement. What is published meanwhile waits in mqtt.js, which
    // fails it with "Connection closed" when this connection goes too.
    await until(() => results(2).length === 1, 'held on the second connection');
    result('made meanwhile 1');
    result('made meanwhile 2');
    broker.ack = true;
    broker.dropAll();
    await until(() => results(3).length === 3, 'all three on the third connection');
    expect(results(3)).toEqual(['held', 'made meanwhile 1', 'made meanwhile 2']);
    expect(results(2)).toEqual(['held']);
    expect(said('warn').some((m) => m.startsWith('[plugin.unsent] The connection closed before 2 message(s) could be sent'))).toBe(true);
    expect(said('error').filter((m) => m.includes('publish error'))).toEqual([]);
  });

  describe('heartbeats', () => {
    class Managed extends Plugin {
      constructor(port, everyTime) {
        super(port);
        this.everyTime = everyTime;
      }

      onConnect() {
        if (this.everyTime || this.connects === 1) this.enableManagement({ intervalSecs: 3600 });
      }
    }
    const beats = (conn) => broker.on(conn, '/heartbeat').map((p) => JSON.parse(p).connects);

    test.each([
      ['onConnect enables management once only', false],
      ['onConnect enables management every time', true],
    ])('old ones are not sent again, and one fresh one follows the reconnect (%s)', async (_name, everyTime) => {
      plugin = new Managed(broker.port, everyTime);
      plugin.run();
      await until(() => beats(1).length === 1, 'the first heartbeat');
      broker.ack = false;
      plugin._publishHeartbeat(); // sent, never acknowledged
      result('sent');
      await until(() => beats(1).length === 2 && results(1).length === 1, 'both on the wire');
      broker.dropAll();
      await offline();
      plugin._publishHeartbeat(); // made with no connection
      result('queued');
      // The two results; neither heartbeat is held.
      expect(plugin._client.outgoingStore.size).toBe(2);
      broker.ack = true;
      await until(() => beats(2).length >= 1 && results(2).length === 2, 'the next connection');
      // Something after it, so a second heartbeat would have arrived by now.
      result('after');
      await until(() => results(2).length === 3, 'the publish after');
      expect(results(2)).toEqual(['sent', 'queued', 'after']);
      // One heartbeat, made on this connection (its `connects` is 2).
      expect(beats(2)).toEqual([2]);
      await until(() => plugin._client.outgoingStore.size === 0, 'every acknowledgement');
    });
  });

  test('a message the broker hangs up on is given up, and what is behind it arrives', async () => {
    await start();
    broker.hangUpOn = 'homecore/events/poison';
    plugin.publishEvent('poison', { n: 1 });
    result('behind');
    plugin.publishState('unsent.a', { n: 1 });
    // One connection fails with it sent, then MAX_SENDS - 1 more send it
    // first and fail; the one after is not sent it.
    const last = 1 + MAX_SENDS;
    await until(() => results(last).length === 1 && broker.on(last, '/a/state').length === 1, 'what was behind it');
    expect(broker.publishes.filter((p) => p.topic.endsWith('/poison')).map((p) => p.conn))
      .toEqual(Array.from({ length: MAX_SENDS }, (_, i) => i + 1));
    expect(said('error').some((m) => m.startsWith(`[plugin.unsent] Dropped a message on homecore/events/poison (7 bytes): ${MAX_SENDS} connections in a row failed`))).toBe(true);
    await until(() => plugin._client.outgoingStore.size === 0, 'every acknowledgement');
    expect(Object.keys(plugin._client.outgoing)).toEqual([]);
  }, 15000);
});
