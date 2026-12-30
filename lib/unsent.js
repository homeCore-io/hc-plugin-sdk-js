'use strict';

/**
 * Messages a failed connection took with it, sent again on the next one, and
 * the size homeCore's broker accepts.
 *
 * mqtt.js keeps every QoS 1 publish in its outgoing store until the broker
 * acknowledges it: the ones sent and not acknowledged when the connection
 * failed, and the ones made while there was none. On the next connection it
 * sends the store again, oldest first, one at a time, before anything newer,
 * also on the new session a plugin gets each time. So nothing is lost. Its
 * own store has no limits, though:
 *
 * - **A retained topic keeps its latest message only.** The older ones would
 *   be replaced the moment they arrived. mqtt.js sent them all.
 * - **Nothing is retried for ever.** A publish that was on the wire for
 *   {@link MAX_SENDS} connections that then failed is dropped as the likely
 *   cause. mqtt.js sent it first on every connection, so a message the broker
 *   hangs up on cost every connection from then on.
 * - **No more than {@link MAX_HELD} are held** while there is no connection.
 *   mqtt.js kept all of them, for as long as the broker was away.
 * - **A heartbeat is not held at all.** It says the plugin is alive now; one
 *   from before the failure, sent on the next connection, says nothing.
 *   mqtt.js sent each one made or unacknowledged since.
 *
 * {@link HeldStore} is mqtt.js's outgoing store with those limits. Each drop
 * is logged. The same rules as the Rust SDK's `unsent.rs`.
 */

const { Readable } = require('stream');

/**
 * How many failed connections a publish may be on the wire for before it is
 * given up.
 */
const MAX_SENDS = 3;

/** The most publishes held while there is no connection. */
const MAX_HELD = 1024;

/**
 * The largest MQTT packet a plugin sends. Matches homeCore's broker, which
 * hangs up on a client that sends a larger one, on every reconnect while the
 * message is sent again.
 */
const MAX_PUBLISH_BYTES = 256 * 1024;

/** The bytes of a payload as it goes on the wire. */
function byteLength(payload) {
  if (typeof payload === 'string') return Buffer.byteLength(payload);
  return payload && typeof payload.length === 'number' ? payload.length : 0;
}

/**
 * The size of a publish to `topic` with `payloadBytes` of payload, as it is
 * held against {@link MAX_PUBLISH_BYTES}: fixed header (at most 5), topic
 * length (2) and, above QoS 0, the packet id (2).
 *
 * @param {string} topic
 * @param {number} payloadBytes
 * @param {number} [qos=1]
 * @returns {number}
 */
function publishSize(topic, payloadBytes, qos = 1) {
  return payloadBytes + Buffer.byteLength(String(topic)) + (qos > 0 ? 9 : 7);
}

/**
 * Whether a publish to `topic` fits in a message homeCore's broker accepts.
 *
 * @param {string} topic
 * @param {string|Buffer|Uint8Array} payload
 * @param {number} [qos=1]
 * @returns {boolean}
 */
function fits(topic, payload, qos = 1) {
  return publishSize(topic, byteLength(payload), qos) <= MAX_PUBLISH_BYTES;
}

/**
 * Why a held publish is not sent after all. Handed to its publish callback,
 * so whoever waits on it is not left waiting. The store has already logged
 * it.
 */
class NotSentAgain extends Error {
  constructor(message) {
    super(message);
    this.name = 'NotSentAgain';
  }
}

const isPublish = (packet) => Boolean(packet) && packet.cmd === 'publish';

/**
 * mqtt.js's outgoing store (its `IStore`), with the limits above.
 *
 * mqtt.js stores a publish with `dup` set when it writes it to the
 * connection, and without it while there is no connection; and it asks for
 * the stream once per connection, when the broker has accepted it and before
 * it sends anything else. That is all this relies on.
 */
class HeldStore {
  /**
   * @param {string} pluginId - For the log lines.
   * @param {(packet: object, err: NotSentAgain) => void} [dropped] - Called
   *   for each publish dropped, so the client can let go of it.
   * @param {(topic: string) => boolean} [notHeld] - Topics whose publishes
   *   are not sent again on the next connection (the heartbeat).
   */
  constructor(pluginId, dropped = () => {}, notHeld = () => false) {
    this._pluginId = pluginId;
    this._dropped = dropped;
    this._notHeld = notHeld;
    /** By packet id, oldest first. */
    this._held = new Map();
    /** Packet ids on the wire on this connection. */
    this._onWire = new Set();
    /** Failed connections each packet id was on the wire for. */
    this._sends = new Map();
    // Since the last connection: for its summary, and to say once that the
    // limit is reached.
    this._replaced = 0;
    this._over = 0;
  }

  /** How many messages are held. */
  get size() { return this._held.size; }

  put(packet, cb) {
    const id = packet.messageId;
    if (isPublish(packet) && packet.dup) {
      // Written to the connection now.
      this._onWire.add(id);
      this._held.set(id, packet);
    } else if (isPublish(packet)) {
      // Made while there is no connection. Its packet id can only be held
      // already when the ids have gone all the way round since.
      const old = this._held.get(id);
      if (old) {
        console.error(
          `[${this._pluginId}] Dropped a message on ${old.topic} held for the next connection: `
          + 'so many have been made since that its packet id is in use again. It is not sent',
        );
        this._forget(old, 'its packet id was used again');
      }
      this._held.set(id, packet);
      this._tidy();
    } else {
      this._held.set(id, packet);
    }
    if (cb) cb();
    return this;
  }

  get(packet, cb) {
    const held = this._held.get(packet.messageId);
    if (held) cb(null, held);
    else if (cb) cb(new Error('missing packet'));
    return this;
  }

  del(packet, cb) {
    const id = packet.messageId;
    const held = this._held.get(id);
    this._held.delete(id);
    this._onWire.delete(id);
    this._sends.delete(id);
    if (held) cb(null, held);
    else if (cb) cb(new Error('missing packet'));
    return this;
  }

  close(cb) {
    if (cb) cb();
  }

  /**
   * What is held, oldest first, for mqtt.js to send on the connection the
   * broker has just accepted.
   */
  createStream() {
    this._settle();
    const packets = [...this._held.values()];
    let next = 0;
    const stream = new Readable({
      objectMode: true,
      read() {
        this.push(next < packets.length ? packets[next++] : null);
      },
    });
    // mqtt.js takes one, sends it, and comes back when it is acknowledged.
    // One it has sent before goes straight to the connection, not through
    // put().
    const read = stream.read.bind(stream);
    stream.read = (n) => {
      const packet = read(n);
      if (isPublish(packet) && packet.dup && this._held.has(packet.messageId)) {
        this._onWire.add(packet.messageId);
      }
      return packet;
    };
    return stream;
  }

  /** A new connection: count the last one's, apply the limits, say so. */
  _settle() {
    for (const id of this._onWire) {
      const packet = this._held.get(id);
      if (!isPublish(packet)) continue;
      const sends = (this._sends.get(id) || 0) + 1;
      this._sends.set(id, sends);
      if (sends >= MAX_SENDS) {
        console.error(
          `[${this._pluginId}] Dropped a message on ${packet.topic} `
          + `(${byteLength(packet.payload)} bytes): ${sends} connections in a row failed with it `
          + 'sent and not acknowledged, so it is taken as what the broker hangs up on. It is not '
          + "sent again; check the broker's log and its permissions for this plugin",
        );
        this._forget(packet, `${sends} connections failed with it sent and not acknowledged`);
      }
    }
    this._onWire.clear();
    this._tidy();
    const held = [...this._held.values()].filter(isPublish).length;
    if (held > 0 || this._replaced > 0 || this._over > 0) {
      console.warn(
        `[${this._pluginId}] Connected with ${held} message(s) not sent or not acknowledged `
        + 'before; they are sent again now, oldest first, before anything newer '
        + `(${this._replaced} were replaced by a newer message on the same retained topic, `
        + `${this._over} dropped over the limit of ${MAX_HELD})`,
      );
    }
    this._replaced = 0;
    this._over = 0;
  }

  /**
   * Keep the latest message of each retained topic, nothing of a topic that
   * is not held, and no more than MAX_HELD: the oldest the broker does not
   * keep go first, then the oldest. Only ever run while nothing is on the
   * wire.
   */
  _tidy() {
    const publishes = [...this._held.values()].filter(isPublish);
    const latest = new Set();
    const kept = [];
    for (let i = publishes.length - 1; i >= 0; i--) {
      const packet = publishes[i];
      if (this._notHeld(String(packet.topic))) {
        // Not an error and not said: a newer one follows the connection.
        this._forget(packet, 'it is only worth sending at the time it is made');
        continue;
      }
      if (packet.retain && latest.has(String(packet.topic))) {
        this._replaced += 1;
        this._forget(packet, 'replaced by a newer message on the same retained topic');
        continue;
      }
      if (packet.retain) latest.add(String(packet.topic));
      kept.push(packet);
    }
    kept.reverse();
    let over = kept.length - MAX_HELD;
    if (over <= 0) return;
    if (this._over === 0) {
      console.error(
        `[${this._pluginId}] More than ${MAX_HELD} messages are held for the next connection. `
        + 'From now until it connects the oldest are dropped as new ones are made: reports the '
        + 'broker does not keep first. homeCore does not get them; the count is logged on connecting',
      );
    }
    this._over += over;
    const why = `more than ${MAX_HELD} messages were held for the next connection`;
    const rest = [];
    for (const packet of kept) {
      if (over > 0 && !packet.retain) {
        over -= 1;
        this._forget(packet, why);
      } else {
        rest.push(packet);
      }
    }
    for (const packet of rest.slice(0, over)) this._forget(packet, why);
  }

  _forget(packet, why) {
    const id = packet.messageId;
    this._held.delete(id);
    this._onWire.delete(id);
    this._sends.delete(id);
    this._dropped(packet, new NotSentAgain(`${packet.topic}: not sent, ${why}`));
  }
}

module.exports = {
  MAX_SENDS,
  MAX_HELD,
  MAX_PUBLISH_BYTES,
  HeldStore,
  NotSentAgain,
  byteLength,
  publishSize,
  fits,
};
