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

/**
 * Retry pace while the broker refuses the login, as the Rust SDK does: 2 s,
 * doubled on each refusal in a row up to a minute, and back to 2 s once a
 * login is accepted.
 */
const REFUSED_BACKOFF_START_MS = 2000;
const REFUSED_BACKOFF_MAX_MS = 60_000;

/**
 * The wait after the `streak`-th refused login in a row: 2, 4, 8, 16, 32,
 * then 60 seconds.
 *
 * @param {number} streak
 * @returns {number} milliseconds
 */
function refusedBackoffMs(streak) {
  const n = Math.min(Math.max(streak, 1) - 1, 6);
  return Math.min(REFUSED_BACKOFF_START_MS * 2 ** n, REFUSED_BACKOFF_MAX_MS);
}

const REPLACED_CODE = 'connection_replaced';
const LOGIN_REFUSED_CODE = 'login_refused';

/**
 * Live connections in this process, as `id@host:port`. Keyed by broker as
 * well as id, as the Rust SDK does: two clients with one id only fight when
 * they share a broker, and tests that each run a broker of their own can
 * reuse an id in parallel.
 */
const liveIds = new Set();

/** The key a connection is claimed under: `id@host:port`. */
function idKey(pluginId, host, port) {
  return `${pluginId}@${host}:${port}`;
}

/** This process already has a connection with this id to this broker. */
class DuplicatePluginError extends Error {
  constructor(pluginId, host, port) {
    super(
      `${pluginId} is already connected to the broker at ${host}:${port} from this `
      + 'process; a second connection with the same id would knock the first off '
      + 'the broker over and over. Run one copy per id.',
    );
    this.name = 'DuplicatePluginError';
    this.pluginId = pluginId;
    this.host = host;
    this.port = port;
  }
}

/**
 * Claim `pluginId` on the broker at `host:port` for this process, or throw
 * DuplicatePluginError.
 */
function claimId(pluginId, host, port) {
  const key = idKey(pluginId, host, port);
  if (liveIds.has(key)) throw new DuplicatePluginError(pluginId, host, port);
  liveIds.add(key);
}

/** Give `pluginId` on `host:port` back once its connection has ended. */
function releaseId(pluginId, host, port) {
  liveIds.delete(idKey(pluginId, host, port));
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
    // The connection_replaced notice is up: raised once while the condition
    // holds, not again on every replaced connection.
    this._noticeRaised = false;
    // Logins refused in a row; drives the slower retry.
    this.refusedStreak = 0;
  }

  /** A CONNACK accepted the connection. */
  connected() {
    this.connects += 1;
    this._connectedAt = this._now();
    this.refusedStreak = 0;
    this._notices.clear(LOGIN_REFUSED_CODE);
    this.tick();
  }

  /**
   * The connection ended. Returns true when it counts as replaced.
   *
   * @param {boolean} [initiated] - This plugin asked for the disconnect
   *   (stopping): never a replaced connection, however soon it comes.
   * @returns {boolean}
   */
  disconnected(initiated = false) {
    const now = this._now();
    const at = this._connectedAt;
    this._connectedAt = null;
    const replaced = !initiated && at != null && now - at <= REPLACED_WITHIN_MS;
    if (replaced) {
      this.replaced += 1;
      this._lastReplaced = now;
      this._recent.push(now);
    }
    this._recent = this._recent.filter((t) => now - t <= REPLACED_WINDOW_MS);
    if (!this._noticeRaised && this._recent.length > REPLACED_NOTICE_AFTER) {
      this._noticeRaised = true;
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

  /**
   * The broker refused the login. Raises `login_refused` (cleared by the
   * next accepted connect) and returns how long to wait before trying again.
   *
   * @returns {number} milliseconds
   */
  loginRefused(reason) {
    this.refusedStreak += 1;
    this._notices.raise(PluginNotice.error(
      LOGIN_REFUSED_CODE,
      `homeCore's broker refused this plugin's login (${reason}). It keeps trying, more slowly.`,
      {
        remedy: "Check the plugin's password in homeCore's plugin config, and that "
          + "its id or address is not on the broker's deny list.",
      },
    ));
    return refusedBackoffMs(this.refusedStreak);
  }

  /**
   * Clear the replaced notice after a quiet spell. Called on every heartbeat
   * and connection change.
   */
  tick() {
    const quiet = this._lastReplaced == null
      || this._now() - this._lastReplaced >= QUIET_CLEAR_MS;
    if (quiet && this._noticeRaised) {
      this._noticeRaised = false;
      this._notices.clear(REPLACED_CODE);
    }
  }
}

module.exports = {
  INSTANCE_ID,
  REPLACED_WITHIN_MS,
  REPLACED_WINDOW_MS,
  REPLACED_NOTICE_AFTER,
  QUIET_CLEAR_MS,
  REFUSED_BACKOFF_START_MS,
  REFUSED_BACKOFF_MAX_MS,
  refusedBackoffMs,
  REPLACED_CODE,
  LOGIN_REFUSED_CODE,
  DuplicatePluginError,
  ConnectionHealth,
  claimId,
  releaseId,
  idKey,
  liveIds,
};
