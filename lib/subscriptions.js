'use strict';

/**
 * Whether the broker accepted each subscription, by topic.
 *
 * A broker that checks topics (Mosquitto with homeCore's permissions) can
 * refuse a subscription. mqtt.js hands the refusal only to the subscribe
 * call's callback, and its own resubscription after a reconnect passes none,
 * so a refused subscription went unnoticed: the plugin simply never heard
 * that topic.
 *
 * This follows the packets instead, so every subscription on the client is
 * checked whoever made it: the SDK's, mqtt.js's resubscription, and any the
 * plugin makes on the client run() returns. A SUBSCRIBE going out is
 * remembered by its packet id; its SUBACK says, per topic and in the same
 * order, accepted or refused (a code of 0x80 or above). A SUBSCRIBE still
 * unanswered when the connection closes gets no answer on this connection,
 * and every topic is subscribed again on the next.
 *
 * Refused topics are logged once each and kept in a set, reported as the
 * `subscription_refused` error notice. A topic accepted later leaves the set,
 * and the notice clears when the set is empty. A new connection empties the
 * set, since every topic is asked for again, but leaves the notice up until
 * the answers say otherwise.
 */

const { PluginNotice } = require('./notices');

const SUBSCRIPTION_REFUSED_CODE = 'subscription_refused';

/** Refused topics the notice names before saying "and N more". */
const LISTED_TOPICS = 5;

/** A SUBACK code that refuses: 0x80 on MQTT 3.1.1, 0x80 and up on 5. */
function isRefusal(code) {
  return (code & 0x80) !== 0;
}

/** The `subscription_refused` notice for these topics, listed in the order given. */
function refusedNotice(topics) {
  const listed = topics.slice(0, LISTED_TOPICS);
  const more = topics.length - listed.length;
  let message = `The broker refused this plugin's subscription to ${listed.join(', ')}`;
  if (more > 0) message += ` and ${more} more`;
  message += ': nothing on those topics reaches the plugin.';
  return PluginNotice.error(SUBSCRIPTION_REFUSED_CODE, message, {
    remedy: "Check the broker's permissions for this plugin. With homeCore's Mosquitto "
      + 'setup a plugin may subscribe to its own homecore/plugins/<plugin id>/ topics '
      + 'and to device topics, and hears commands only for its own devices.',
  });
}

/** Reads the broker's answer to every subscription on one client. */
class SubscriptionAnswers {
  /**
   * @param {import('./notices').PluginNotices} notices
   * @param {(message: string) => void} logError
   */
  constructor(notices, logError) {
    this._notices = notices;
    this._logError = logError;
    /** SUBSCRIBEs sent and not yet answered: packet id → topics, in order. */
    this._sent = new Map();
    /** Topics the broker refused. The notice lists them sorted, as the Rust SDK does. */
    this.refused = new Set();
  }

  /** Follow `client`'s packets. */
  watch(client) {
    client.on('packetsend', (packet) => this.sent(packet));
    client.on('packetreceive', (packet) => this.received(packet));
    client.on('close', () => this.closed());
  }

  /** A packet went out. */
  sent(packet) {
    if (!packet || packet.cmd !== 'subscribe') return;
    const topics = (packet.subscriptions || []).map((s) => s.topic);
    this._sent.set(packet.messageId, topics);
  }

  /** A packet came in. */
  received(packet) {
    if (!packet) return;
    if (packet.cmd === 'connack') {
      // Every subscription is asked for again on a new connection; the
      // notice stays until their answers say otherwise.
      this.refused.clear();
      return;
    }
    if (packet.cmd !== 'suback') return;
    const topics = this._sent.get(packet.messageId);
    if (!topics) return;
    this._sent.delete(packet.messageId);
    const granted = packet.granted || [];
    topics.forEach((topic, i) => {
      // One code per topic; a SUBACK short of codes says nothing of the rest.
      if (typeof granted[i] !== 'number') return;
      if (isRefusal(granted[i])) {
        if (!this.refused.has(topic)) {
          this.refused.add(topic);
          this._logError(
            "The broker refused this plugin's subscription: nothing on that topic will "
            + `arrive. Check the broker's permissions for this plugin (topic ${topic})`,
          );
        }
      } else {
        this.refused.delete(topic);
      }
    });
    if (this.refused.size === 0) {
      this._notices.clear(SUBSCRIPTION_REFUSED_CODE);
    } else {
      this._notices.raise(refusedNotice([...this.refused].sort()));
    }
  }

  /** The connection closed: what was sent and unanswered won't be answered on it. */
  closed() {
    this._sent.clear();
  }
}

module.exports = {
  SUBSCRIPTION_REFUSED_CODE,
  SubscriptionAnswers,
  refusedNotice,
};
