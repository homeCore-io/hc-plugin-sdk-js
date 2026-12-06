'use strict';

/**
 * The broker connection's own health: who this process is, how often it has
 * connected, whether something keeps knocking it off, and whether its login
 * is refused.
 *
 * Two MQTT clients with one id push each other off the broker every couple of
 * seconds, and each one, seen from inside, merely "reconnects". A connection
 * that ends within REPLACED_WITHIN_MS of being accepted counts as *replaced*;
 * more than REPLACED_NOTICE_AFTER of those within REPLACED_WINDOW_MS raises
 * the `connection_replaced` error notice, and QUIET_CLEAR_MS without one
 * clears it. All of it goes out on the heartbeat (`instance_id`, `pid`,
 * `connects`, `replaced`), so homeCore can tell two copies of a plugin apart
 * without a shell on the host.
 */

const crypto = require('crypto');
const { PluginNotice } = require('./notices');

/**
 * Chosen once per process start, not per reconnect: two different values for
 * one plugin id means two processes are running it.
 */
const INSTANCE_ID = crypto.randomBytes(16).toString('hex');

const REPLACED_WITHIN_MS = 5000;
const REPLACED_WINDOW_MS = 5 * 60 * 1000;
const REPLACED_NOTICE_AFTER = 3;
const QUIET_CLEAR_MS = 5 * 60 * 1000;

const REPLACED_CODE = 'connection_replaced';
const LOGIN_REFUSED_CODE = 'login_refused';

/** Plugin ids with a live connection in this process. */
const liveIds = new Set();

/** This process already runs a plugin with this id. */
class DuplicatePluginError extends Error {
  constructor(pluginId) {
    super(
      `${pluginId} is already connected from this process; a second connection `
      + 'with the same id would knock the first off the broker over and over. '
      + 'Run one copy per id.',
    );
    this.name = 'DuplicatePluginError';
    this.pluginId = pluginId;
  }
}

/** Claim `pluginId` for this process, or throw DuplicatePluginError. */
function claimId(pluginId) {
  if (liveIds.has(pluginId)) throw new DuplicatePluginError(pluginId);
  liveIds.add(pluginId);
}

/** Give `pluginId` back once its connection has ended. */
function releaseId(pluginId) {
  liveIds.delete(pluginId);
}

/**
 * Counts connects and replaced connections, and raises and clears the
 * connection notices. `now` is for tests.
 */
class ConnectionHealth {
  /**
   * @param {import('./notices').PluginNotices} notices
   * @param {() => number} [now]
   */
  constructor(notices, now = Date.now) {
    this._notices = notices;
    this._now = now;
    this.connects = 0;
    this.replaced = 0;
    this._connectedAt = null;
    this._recent = [];
    this._lastReplaced = null;
  }

  /** A CONNACK accepted the connection. */
  connected() {
    this.connects += 1;
    this._connectedAt = this._now();
    this._notices.clear(LOGIN_REFUSED_CODE);
    this.tick();
  }

  /**
   * The connection ended. Returns true when it counts as replaced.
   * @returns {boolean}
   */
  disconnected() {
    const now = this._now();
    const at = this._connectedAt;
    this._connectedAt = null;
    const replaced = at != null && now - at <= REPLACED_WITHIN_MS;
    if (replaced) {
      this.replaced += 1;
      this._lastReplaced = now;
      this._recent.push(now);
    }
    this._recent = this._recent.filter((t) => now - t <= REPLACED_WINDOW_MS);
    if (this._recent.length > REPLACED_NOTICE_AFTER) {
      this._notices.raise(PluginNotice.error(
        REPLACED_CODE,
        "Another connection keeps taking this plugin's place on the broker "
        + `(${this._recent.length} times in the last 5 minutes), so commands can `
        + 'reach the wrong copy and be lost.',
        {
          remedy: 'Look for a second copy of this plugin running with the same id '
            + "(homeCore's broker connections list shows both), and stop the extra one.",
        },
      ));
    } else {
      this.tick();
    }
    return replaced;
  }

  /** The broker refused the login. Raised until a connect succeeds. */
  loginRefused(reason) {
    this._notices.raise(PluginNotice.error(
      LOGIN_REFUSED_CODE,
      `homeCore's broker refused this plugin's login (${reason}). It keeps trying, more slowly.`,
      {
        remedy: "Check the plugin's password in homeCore's plugin config, and that "
          + "its id or address is not on the broker's deny list.",
      },
    ));
  }

  /**
   * Clear the replaced notice after a quiet spell. Called on every heartbeat
   * and connection change.
   */
  tick() {
    const quiet = this._lastReplaced == null
      || this._now() - this._lastReplaced >= QUIET_CLEAR_MS;
    if (quiet && this._notices.has(REPLACED_CODE)) this._notices.clear(REPLACED_CODE);
  }
}

module.exports = {
  INSTANCE_ID,
  REPLACED_WITHIN_MS,
  REPLACED_WINDOW_MS,
  REPLACED_NOTICE_AFTER,
  QUIET_CLEAR_MS,
  REPLACED_CODE,
  LOGIN_REFUSED_CODE,
  DuplicatePluginError,
  ConnectionHealth,
  claimId,
  releaseId,
  liveIds,
};
