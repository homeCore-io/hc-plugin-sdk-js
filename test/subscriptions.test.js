'use strict';

// The broker's answer to each subscription: a refusal is logged, named in the
// subscription_refused notice, cleared when the topic is accepted, and the
// set starts over on each connection. Also TCP_NODELAY on the MQTT socket.
//
// The first half drives SubscriptionAnswers with packets; the second runs the
// real mqtt.js against a small in-process broker that speaks just enough
// MQTT 3.1.1 to refuse subscriptions, so mqtt.js's own resubscription after
// a reconnect is checked too.

const net = require('net');
const { PluginNotices } = require('../lib/notices');
const { SubscriptionAnswers, SUBSCRIPTION_REFUSED_CODE, refusedNotice } = require('../lib/subscriptions');
const { PluginBase } = require('../index');
const connection = require('../lib/connection');

const subscribe = (messageId, ...topics) => ({
  cmd: 'subscribe', messageId, subscriptions: topics.map((topic) => ({ topic, qos: 1 })),
});
const suback = (messageId, ...granted) => ({ cmd: 'suback', messageId, granted });
const connack = { cmd: 'connack', returnCode: 0, sessionPresent: false };

describe('SubscriptionAnswers', () => {
  let notices;
  let logged;
  let answers;

  beforeEach(() => {
    notices = new PluginNotices();
    logged = [];
    answers = new SubscriptionAnswers(notices, (m) => logged.push(m));
    answers.received(connack);
  });

  const notice = () => notices.snapshot().find((n) => n.code === SUBSCRIPTION_REFUSED_CODE);

  test('a refusal is pinned on the topic it answers', () => {
    answers.sent(subscribe(1, 'a/cmd'));
    answers.sent(subscribe(2, 'b/cmd'));
    answers.received(suback(2, 128));
    answers.received(suback(1, 1));
    expect([...answers.refused]).toEqual(['b/cmd']);
    expect(notice().level).toBe('error');
    expect(notice().message).toBe(
      "The broker refused this plugin's subscription to b/cmd: nothing on those topics reaches the plugin.",
    );
    expect(notice().remedy).toMatch(/^Check the broker's permissions for this plugin\./);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toMatch(/The broker refused this plugin's subscription: nothing on that topic will arrive\. Check the broker's permissions for this plugin.*b\/cmd/);
  });

  test('one SUBSCRIBE with several topics: each code answers its own topic', () => {
    answers.sent(subscribe(3, 'a', 'b', 'c'));
    answers.received(suback(3, 1, 0x80, 0));
    expect([...answers.refused]).toEqual(['b']);
  });

  test('MQTT 5 reason codes of 0x80 and above refuse too', () => {
    answers.sent(subscribe(4, 'a', 'b'));
    answers.received(suback(4, 0x87, 0x01));
    expect([...answers.refused]).toEqual(['a']);
  });

  test('logged once per topic, however often it is refused', () => {
    answers.sent(subscribe(1, 'a'));
    answers.received(suback(1, 128));
    answers.sent(subscribe(2, 'a'));
    answers.received(suback(2, 128));
    expect(logged).toHaveLength(1);
  });

  test('a topic accepted later leaves the set; the notice clears when none is left', () => {
    answers.sent(subscribe(1, 'a', 'b'));
    answers.received(suback(1, 128, 128));
    expect(notice().message).toMatch(/subscription to a, b:/);
    answers.sent(subscribe(2, 'a'));
    answers.received(suback(2, 1));
    expect(notice().message).toMatch(/subscription to b:/);
    answers.sent(subscribe(3, 'b'));
    answers.received(suback(3, 1));
    expect(notices.has(SUBSCRIPTION_REFUSED_CODE)).toBe(false);
  });

  test('a new connection starts the set over but keeps the notice until answers come', () => {
    answers.sent(subscribe(1, 'a'));
    answers.received(suback(1, 128));
    answers.closed();
    answers.received(connack);
    expect(answers.refused.size).toBe(0);
    expect(notices.has(SUBSCRIPTION_REFUSED_CODE)).toBe(true);
    // Refused again on the new connection: logged again, notice still up.
    answers.sent(subscribe(1, 'a'));
    answers.received(suback(1, 128));
    expect(logged).toHaveLength(2);
    expect(notices.has(SUBSCRIPTION_REFUSED_CODE)).toBe(true);
    // Accepted on the next one: cleared.
    answers.closed();
    answers.received(connack);
    answers.sent(subscribe(1, 'a'));
    answers.received(suback(1, 1));
    expect(notices.has(SUBSCRIPTION_REFUSED_CODE)).toBe(false);
  });

  test('a SUBACK for a SUBSCRIBE sent before the connection closed is ignored', () => {
    answers.sent(subscribe(1, 'a'));
    answers.closed();
    answers.received(connack);
    answers.received(suback(1, 128));
    expect(answers.refused.size).toBe(0);
    expect(notices.has(SUBSCRIPTION_REFUSED_CODE)).toBe(false);
  });

  test('the notice names five topics, then counts the rest', () => {
    const n = refusedNotice(['a', 'b', 'c', 'd', 'e', 'f', 'g']);
    expect(n.message).toBe(
      "The broker refused this plugin's subscription to a, b, c, d, e and 2 more: "
      + 'nothing on those topics reaches the plugin.',
    );
    expect(n.remedy).toBe(
      "Check the broker's permissions for this plugin. With homeCore's Mosquitto setup "
      + 'a plugin may subscribe to its own homecore/plugins/<plugin id>/ topics and to '
      + 'device topics, and hears commands only for its own devices.',
    );
  });
});

// ── against a broker ──────────────────────────────────────────────────────

/** MQTT's variable-length "remaining length". */
function encodeLength(n) {
  const out = [];
  do {
    let byte = n % 128;
    n = Math.floor(n / 128);
    if (n > 0) byte |= 0x80;
    out.push(byte);
  } while (n > 0);
  return Buffer.from(out);
}

/**
 * Just enough of an MQTT 3.1.1 broker: accepts every login, answers each
 * SUBSCRIBE refusing the topics in `refuse`, acknowledges QoS 1 publishes and
 * pings, and records the topics of every SUBSCRIBE it gets.
 */
class TinyBroker {
  constructor() {
    this.refuse = new Set();
    this.subscribes = [];
    this.sockets = new Set();
    this.server = net.createServer((socket) => this._serve(socket));
  }

  listen() {
    return new Promise((resolve) => this.server.listen(0, '127.0.0.1', () => {
      this.port = this.server.address().port;
      resolve();
    }));
  }

  /** Drop every connection, as a broker restart would. */
  dropAll() {
    for (const s of this.sockets) s.destroy();
  }

  close() {
    this.dropAll();
    return new Promise((resolve) => this.server.close(resolve));
  }

  _serve(socket) {
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));
    socket.on('error', () => {});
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
        this._packet(socket, header, body);
      }
    });
  }

  _packet(socket, header, body) {
    const type = header >> 4;
    if (type === 1) { // CONNECT
      socket.write(Buffer.from([0x20, 0x02, 0x00, 0x00]));
    } else if (type === 3 && ((header >> 1) & 3) === 1) { // PUBLISH, QoS 1
      const topicLen = body.readUInt16BE(0);
      socket.write(Buffer.concat([Buffer.from([0x40, 0x02]), body.subarray(2 + topicLen, 4 + topicLen)]));
    } else if (type === 8) { // SUBSCRIBE
      const id = body.subarray(0, 2);
      const topics = [];
      const codes = [];
      let at = 2;
      while (at < body.length) {
        const n = body.readUInt16BE(at);
        const topic = body.subarray(at + 2, at + 2 + n).toString();
        const qos = body[at + 2 + n];
        at += 3 + n;
        topics.push(topic);
        codes.push(this.refuse.has(topic) ? 0x80 : qos);
      }
      this.subscribes.push(topics);
      const payload = Buffer.concat([id, Buffer.from(codes)]);
      socket.write(Buffer.concat([Buffer.from([0x90]), encodeLength(payload.length), payload]));
    } else if (type === 12) { // PINGREQ
      socket.write(Buffer.from([0xd0, 0x00]));
    }
  }
}

/** Resolve once `check()` holds, polling; fail after two seconds. */
async function until(check, what) {
  const deadline = Date.now() + 2000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}

class Plugin extends PluginBase {
  onCommand() {}
}

describe('against a broker', () => {
  let broker;
  let plugin;

  beforeEach(async () => {
    broker = new TinyBroker();
    await broker.listen();
    jest.spyOn(console, 'log').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    jest.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(async () => {
    if (plugin) await plugin.stop();
    plugin = null;
    await broker.close();
    connection.liveIds.clear();
    jest.restoreAllMocks();
  });

  const refusedNow = () => plugin.notices.has(SUBSCRIPTION_REFUSED_CODE);

  test('a refused subscription raises the notice naming that topic, and logs it', async () => {
    broker.refuse.add('homecore/devices/other/sensor/state');
    plugin = new Plugin({ pluginId: 'plugin.sub_test', brokerPort: broker.port });
    plugin.onConnect = () => {
      plugin.registerDevice('light.01', 'One', {});
      plugin.subscribeState('other.sensor');
    };
    plugin.run();
    await until(refusedNow, 'the notice');
    const n = plugin.notices.snapshot().find((x) => x.code === SUBSCRIPTION_REFUSED_CODE);
    expect(n.message).toBe(
      "The broker refused this plugin's subscription to homecore/devices/other/sensor/state: "
      + 'nothing on those topics reaches the plugin.',
    );
    expect(console.error).toHaveBeenCalledWith(expect.stringMatching(
      /^\[plugin\.sub_test\] The broker refused this plugin's subscription: .*homecore\/devices\/other\/sensor\/state/,
    ));
    // The command topic was accepted and is not named.
    expect(plugin._subscriptions.refused).toEqual(new Set(['homecore/devices/other/sensor/state']));
  });

  test('mqtt.js\'s own resubscription after a reconnect is checked, and the set starts over', async () => {
    plugin = new Plugin({ pluginId: 'plugin.sub_test', brokerPort: broker.port });
    plugin.run();
    await until(() => plugin.connects === 1, 'the first connect');
    // Subscribed outside onConnect, so after a reconnect only mqtt.js's own
    // resubscription asks for it again.
    plugin._client.subscribe('custom/topic', { qos: 1 });
    await until(() => broker.subscribes.some((t) => t.includes('custom/topic')), 'the subscribe');
    expect(refusedNow()).toBe(false);

    // The broker comes back with the topic forbidden.
    broker.refuse.add('custom/topic');
    broker.subscribes = [];
    broker.dropAll();
    await until(refusedNow, 'the notice after the reconnect');
    expect(plugin.connects).toBe(2);
    expect(plugin._subscriptions.refused).toEqual(new Set(['custom/topic']));

    // Allowed again: the topic leaves the set and the notice clears.
    broker.refuse.clear();
    plugin._client.subscribe('custom/topic', { qos: 1 });
    await until(() => !refusedNow(), 'the notice to clear');
  });

  test('a refused state subscription is asked for again on each connect', async () => {
    const state = 'homecore/devices/other/sensor/state';
    broker.refuse.add(state);
    plugin = new Plugin({ pluginId: 'plugin.sub_test', brokerPort: broker.port });
    plugin.run();
    plugin.subscribeState('other.sensor');
    await until(refusedNow, 'the notice');

    // Still refused after a reconnect: mqtt.js forgot the topic when it was
    // refused, so only the SDK asks again, and the notice stays up.
    broker.subscribes = [];
    broker.dropAll();
    await until(() => plugin.connects === 2, 'the reconnect');
    await until(() => broker.subscribes.some((t) => t.includes(state)), 'the state resubscribe');
    await until(() => plugin._subscriptions.refused.has(state), 'the answer');
    expect(refusedNow()).toBe(true);

    // Allowed once the broker comes back: cleared.
    broker.refuse.clear();
    broker.dropAll();
    await until(() => plugin.connects === 3, 'the second reconnect');
    await until(() => !refusedNow(), 'the notice to clear');
  });

  test('the MQTT socket has TCP_NODELAY, on every connection', async () => {
    const spy = jest.spyOn(net.Socket.prototype, 'setNoDelay');
    plugin = new Plugin({ pluginId: 'plugin.sub_test', brokerPort: broker.port });
    plugin.run();
    await until(() => plugin.connects === 1, 'the first connect');
    const first = plugin._client.stream;
    expect(spy.mock.contexts).toContain(first);
    expect(spy.mock.calls[spy.mock.contexts.indexOf(first)]).toEqual([true]);
    broker.dropAll();
    await until(() => plugin.connects === 2, 'the reconnect');
    const second = plugin._client.stream;
    expect(second).not.toBe(first);
    expect(spy.mock.contexts).toContain(second);
    expect(spy.mock.calls[spy.mock.contexts.indexOf(second)]).toEqual([true]);
  });
});
