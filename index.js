'use strict';

/**
 * homecore-plugin-sdk — Node.js SDK for homeCore device plugins.
 *
 * @example
 * const { PluginBase } = require('homecore-plugin-sdk');
 *
 * class MyLightPlugin extends PluginBase {
 *   constructor() {
 *     super({ pluginId: 'plugin.mylight' });
 *   }
 *
 *   onCommand(deviceId, payload) {
 *     console.log(`Command for ${deviceId}:`, payload);
 *     this.publishState(deviceId, { on: payload.on ?? false });
 *   }
 *
 *   onConnect() {
 *     // 'mylight.desk' — its topics are homecore/devices/mylight/desk/…
 *     this.registerDevice(this.deviceId('desk'), 'My Light', {
 *       on: { type: 'boolean' },
 *       brightness_pct: { type: 'number', minimum: 0, maximum: 100 },
 *     });
 *   }
 * }
 *
 * new MyLightPlugin().run();
 */

const mqtt = require('mqtt');
const fs = require('fs');

const { NoticeLevel, PluginNotice, PluginNotices } = require('./lib/notices');
const {
  Action, Capabilities, Concurrency, ItemOp, RequiresRole,
} = require('./lib/capabilities');
const { StreamContext, StreamTerminated } = require('./lib/streaming');
const { ApiAccess } = require('./lib/access');
const {
  AlertSeverity, AlertActionTarget, AlertAction, PluginAlertKind, PluginAlert,
} = require('./lib/alerts');
const { DeviceTracker, scopedSnapshotPath } = require('./lib/persistence');
const configFile = require('./lib/configFile');
const ui = require('./lib/ui');
const upload = require('./lib/upload');
const supervised = require('./lib/supervised');
const stopping = require('./lib/stopping');
const connection = require('./lib/connection');
const { SubscriptionAnswers } = require('./lib/subscriptions');
const unsent = require('./lib/unsent');
const deviceIds = require('./lib/device_id');
const {
  deviceTopic, parseDeviceTopic, notADeviceId, instanceOf, validInstance,
  validLocalId, localId, deviceIdFor, DEVICE_TOPICS, LOCAL_ID_MAX, INSTANCE_MAX,
} = deviceIds;
const splitDeviceId = deviceIds.split;

/**
 * Refuse an id that is not `<instance>.<local id>`: core would refuse its
 * registration, and it has no topics to publish or subscribe on.
 *
 * @param {*} deviceId
 * @throws {Error}
 */
function requireDeviceId(deviceId) {
  if (!splitDeviceId(deviceId)) throw new Error(notADeviceId(deviceId));
}
const { PluginUi, UiSlot, UiError } = ui;
const { SUPERVISED_ENV } = supervised;
const { DuplicatePluginError, INSTANCE_ID } = connection;
const { MAX_PUBLISH_BYTES } = unsent;

/**
 * mqtt.js's reconnect wait. While the broker refuses the login it is
 * connection.refusedBackoffMs instead: 2 s doubling to a minute.
 */
const RECONNECT_PERIOD_MS = 1000;

/**
 * How long stop() waits for the goodbye and the DISCONNECT to go out before
 * closing the connection without them. A broker that is down never
 * acknowledges the queued QoS 1 messages, and mqtt.js's graceful end waits
 * for exactly that. Inside homeCore's 2 seconds with the onStop hook's 1.
 */
const END_LIMIT_MS = 700;

/** How much of a forwarded log line's message is kept when the line is too large. */
const CUT_LOG_MESSAGE_CHARS = 4000;

/**
 * This SDK's version, reported in every heartbeat. Informational — it tells an
 * operator which SDK to rebuild against; it is not what core checks
 * compatibility on.
 */
const SDK_VERSION = '0.4.20';

/**
 * After the set of registered devices changes, a heartbeat goes out this long
 * after the last change of a burst, so homeCore's count of the plugin's
 * devices does not wait for the next regular beat; and no later than the
 * second number after the first change, however long the changes keep coming.
 * The same two numbers in the Rust, Python and .NET SDKs.
 */
const DEVICE_CHANGE_QUIET_MS = 2000;
const DEVICE_CHANGE_MAX_WAIT_MS = 5000;

/**
 * The wire protocol this SDK speaks, which is core's hc-types version. Core
 * compares it against its own to decide whether the two agree on the shape of
 * a device, an event, and a command.
 */
const PROTOCOL_VERSION = '0.1.5';

/**
 * Base class for homeCore plugins written in Node.js.
 *
 * Subclasses must override {@link PluginBase#onCommand} and optionally
 * {@link PluginBase#onConnect}.  Call {@link PluginBase#run} to connect.
 */
/**
 * A partial that takes attribute names out of the device's stored state:
 * `{ _hc: { remove: [...] } }`, for `publishStatePartial`. For names a plugin
 * no longer publishes (moved to the shared vocabulary): homeCore keeps a
 * `null` in a partial as a null, so sending the old name as `null` would
 * leave it there.
 *
 * @param {string[]} names
 * @returns {object}
 */
/**
 * A command's own id, `_hc.command_id`, as homeCore stamped it; `null` for a
 * command from a homeCore older than command ids. Read it before queuing the
 * command, and pass it (or the command) to `publishCommandResult`, so
 * homeCore settles exactly this command.
 *
 * @param {object} command - A command payload from homeCore.
 * @returns {string|null}
 */
function commandId(command) {
  const hc = command && typeof command === 'object' ? command._hc : null;
  const id = hc && typeof hc === 'object' ? hc.command_id : null;
  return typeof id === 'string' ? id : null;
}

/**
 * The keys homeCore adds to every command for its own bookkeeping: `_hc` (who
 * sent it, and the command's id) and `correlation_id`. They are not device
 * attributes; a plugin that reports or refuses keys it does not know must
 * leave these out, or it complains about every command.
 */
const COMMAND_METADATA_KEYS = Object.freeze(['_hc', 'correlation_id']);

/**
 * What a command asks of the device: the payload without homeCore's own keys
 * ({@link COMMAND_METADATA_KEYS}). Use this, not the raw payload, when looking
 * for keys the device cannot take or when passing a command on to a device.
 * Read `commandId(command)` from the raw payload first.
 *
 * @param {object} command - A command payload from homeCore.
 * @returns {object} A new object; `{}` for anything that is not an object.
 */
function commandFields(command) {
  if (!command || typeof command !== 'object' || Array.isArray(command)) return {};
  return Object.fromEntries(Object.entries(command).filter(([k]) => !COMMAND_METADATA_KEYS.includes(k)));
}

/** `patch` carrying `command`'s id in `_hc`, so homeCore ties it to that command. */
function withCommandId(patch, command) {
  const id = commandId(command);
  if (id == null || !patch || typeof patch !== 'object' || Array.isArray(patch)) return patch;
  const hc = patch._hc && typeof patch._hc === 'object' ? patch._hc : {};
  return { ...patch, _hc: { ...hc, command_id: id } };
}

function removalPatch(names) {
  return { _hc: { remove: [...names] } };
}

class PluginBase {
  /**
   * @param {object} options
   * @param {string} options.pluginId     - Unique plugin identifier.
   * @param {string} [options.brokerHost] - MQTT broker host (default: 127.0.0.1).
   * @param {number} [options.brokerPort] - MQTT broker port (default: 1883).
   * @param {string} [options.password]   - MQTT password for this plugin.
   */
  constructor({
    pluginId,
    brokerHost = process.env.HC_BROKER_HOST || '127.0.0.1',
    brokerPort = parseInt(process.env.HC_BROKER_PORT || '1883', 10),
    password   = process.env.HC_PLUGIN_PASSWORD || '',
  } = {}) {
    if (!pluginId) throw new Error('pluginId is required');
    this.pluginId   = pluginId;
    this.brokerHost = brokerHost;
    this.brokerPort = brokerPort;
    this.password   = password;
    /** @type {import('mqtt').MqttClient|null} */
    this._client = null;
    this._startedAt = Date.now();
    this._managementEnabled = false;
    this._configPath = null;
    this._version = null;
    this._heartbeatTimer = null;
    this._logForwardEnabled = false;
    this._logForwardLevel = 'info';
    this._logLevel = null;

    /**
     * Conditions this plugin is currently reporting about itself. Raised and
     * cleared by your code, republished in full on every heartbeat.
     * @type {PluginNotices}
     */
    this.notices = new PluginNotices(() => this._onNoticesChanged());

    // Devices this plugin has registered. Drives the heartbeat's device_count,
    // decides which command topics we subscribe to, and — once persistence is
    // enabled — survives a restart so reconcileDevices can tell what has since
    // disappeared.
    this._devices = new DeviceTracker(() => this._onDevicesChanged());
    // The heartbeat owed for a burst of device changes: its timer and when
    // the burst began (performance.now()).
    this._deviceBeatTimer = null;
    this._deviceBeatFirst = null;
    this._capabilities = null;
    this._activeStreams = new Map();

    // The plugin's own screens, when it carries them: what the manifest
    // declares, and the folder the files are served from.
    this._ui = null;
    this._uiDir = null;

    // The alerts last published, by topic, so a reconnect can say them again:
    // core's broker forgets retained messages when it restarts, and an alert
    // set an hour ago must not vanish because core did.
    this._alerts = new Map();

    /** @type {Promise<void>|null} set once stop() has begun */
    this._stopping = null;
    // Set as stop() begins, before _stopping can be: onStop runs in between.
    this._stopBegun = false;

    /** @type {{host: string, port: number}|null} the broker run() claimed this id on */
    this._claim = null;

    // REST access from core, once it has sent it (see onApiAccess), and
    // whoever is waiting for it in waitForApiAccess.
    /** @type {ApiAccess|null} */
    this._apiAccess = null;
    this._apiAccessWaiters = [];

    // Connects, replaced connections and a refused login, for the heartbeat
    // and the connection notices.
    this._connection = new connection.ConnectionHealth(this.notices);
    // The broker's answer to each subscription, and the subscription_refused
    // notice when it says no.
    this._subscriptions = new SubscriptionAnswers(
      this.notices,
      (message) => console.error(`[${this.pluginId}] ${message}`),
    );
    // Devices whose state subscribeState asked for, so a reconnect asks again.
    this._stateSubscriptions = new Set();
    this._droppedCommands = 0;
    // Publishes mqtt.js handed back when a connection closed, to make again.
    this._again = [];
    // Whether the last heartbeat was too large to carry its notices.
    this._heartbeatTooLarge = false;
    // Whether a heartbeat was made since the broker last accepted a
    // connection; the connect handler makes one when onConnect did not.
    this._beatSinceConnect = false;
    // Free-form, plugin-specific facts for whoever is troubleshooting, sent
    // on every heartbeat. See setDiagnostic.
    this._diagnostics = {};
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * The device id for one of this plugin's devices: its instance and the local
   * id (`abc` → `hue.abc` for `plugin.hue`). Such a device's topics are in the
   * plugin's branch, `homecore/devices/hue/abc/…`. Build the local id with
   * `localId([...])` from the device's permanent upstream identity.
   *
   * @param {string} local - `a-z 0-9 _ -`, starting with a letter or digit, at most 64.
   * @returns {string}
   * @throws {Error} when the local id (or this plugin's instance) is not valid.
   */
  deviceId(local) {
    if (!deviceIds.validInstance(deviceIds.instanceOf(this.pluginId))) {
      throw new Error(
        `plugin id ${JSON.stringify(this.pluginId)} names no valid instance, so its devices ` +
          `can have no ids (plugin.<a-z 0-9 ->, at most ${deviceIds.INSTANCE_MAX}, not plugin.core)`,
      );
    }
    const id = deviceIds.deviceIdFor(this.pluginId, local);
    if (id === null) {
      throw new Error(
        `not a valid local device id: ${JSON.stringify(local)} (a-z 0-9 _ -, at most 64)`,
      );
    }
    return id;
  }

  /**
   * Publish a device state update (retained, QoS 1).
   *
   * @param {string} deviceId - Canonical homeCore device identifier.
   * @param {object} state    - Attribute map to publish.
   * @param {object} [options] - Optional publish metadata.
   * @param {object} [options.change] - `_hc.change` payload describing provenance.
   * @returns {boolean} `true` when the message was handed to the MQTT client
   *   (sent now, or held for the next connection); `false` when it was not
   *   sent: larger than homeCore's broker accepts, or called before `run()`.
   *   Either is logged.
   */
  publishState(deviceId, state, options = {}) {
    const topic   = deviceTopic(deviceId, 'state');
    const payload = JSON.stringify(this._withStateChangeMetadata(state, options.change));
    return this._publish(topic, payload, { retain: true, qos: 1 });
  }

  /**
   * Publish a device registration payload.
   *
   * @param {string} deviceId       - Stable unique device identifier.
   * @param {string} name           - Human-readable label.
   * @param {object} capabilities   - JSON Schema object for device attributes.
   * @param {string|null} [area]    - Optional room/zone assignment.
   * @throws {Error} for a `deviceId` that is not `<instance>.<local id>`;
   *   nothing is sent.
   * @returns {boolean} Whether it was handed to the MQTT client; see {@link PluginBase#publishState}.
   */
  registerDevice(deviceId, name, capabilities, area = null) {
    requireDeviceId(deviceId);
    const topic   = `homecore/plugins/${this.pluginId}/register`;
    const payload = JSON.stringify({ device_id: deviceId, plugin_id: this.pluginId, name, area, capabilities });
    const sent = this._publish(topic, payload, { qos: 1 });
    this._trackDevice(deviceId);
    return sent;
  }

  /**
   * Register a device by type name.
   *
   * Instead of providing a full capability schema, supply a `deviceType` string
   * that homeCore resolves against its built-in device-type catalog.  This is the
   * recommended registration path for well-known device categories.
   *
   * Example types: `"light"`, `"switch"`, `"motion_sensor"`, `"contact_sensor"`,
   * `"temperature_sensor"`, `"power_monitor"`, `"cover"`, `"lock"`,
   * `"climate"`, `"virtual_switch"`, …
   *
   * @param {string}      deviceId   - Stable unique device identifier.
   * @param {string}      name       - Human-readable label.
   * @param {string}      deviceType - Type name from the device-type catalog.
   * @param {string|null} [area]     - Optional room/zone assignment.
   * @throws {Error} for a `deviceId` that is not `<instance>.<local id>`;
   *   nothing is sent.
   * @returns {boolean} Whether it was handed to the MQTT client; see {@link PluginBase#publishState}.
   */
  registerDeviceTyped(deviceId, name, deviceType, area = null) {
    requireDeviceId(deviceId);
    const topic   = `homecore/plugins/${this.pluginId}/register`;
    const payload = JSON.stringify({ device_id: deviceId, plugin_id: this.pluginId, name, area, device_type: deviceType });
    const sent = this._publish(topic, payload, { qos: 1 });
    this._trackDevice(deviceId);
    return sent;
  }

  /**
   * Retire a device from homeCore by clearing retained topics and publishing
   * a plugin-scoped unregister message.
   *
   * @param {string} deviceId - Stable unique device identifier.
   * @returns {boolean} Whether all four messages were handed to the MQTT
   *   client; see {@link PluginBase#publishState}.
   */
  unregisterDevice(deviceId) {
    const cleared = [
      this._publish(deviceTopic(deviceId, 'state'), '', { retain: true, qos: 1 }),
      this._publish(deviceTopic(deviceId, 'availability'), '', { retain: true, qos: 1 }),
      this._publish(deviceTopic(deviceId, 'schema'), '', { retain: true, qos: 1 }),
    ];
    const topic = `homecore/plugins/${this.pluginId}/unregister`;
    const payload = JSON.stringify({ device_id: deviceId });
    const sent = this._publish(topic, payload, { qos: 1 });
    this.unsubscribeCommands(deviceId);
    this._devices.delete(deviceId);
    return sent && cleared.every(Boolean);
  }

  /**
   * Receive commands for one device.
   *
   * Every `registerDevice*` call does this for you, so you rarely need it.
   * Reach for it only when homeCore knows about a device this plugin did not
   * register.
   *
   * @param {string} deviceId
   * @throws {Error} for a `deviceId` that is not `<instance>.<local id>`.
   */
  subscribeCommands(deviceId) {
    requireDeviceId(deviceId);
    this._trackDevice(deviceId);
  }

  /** Stop receiving commands for one device. */
  unsubscribeCommands(deviceId) {
    if (this._client) this._client.unsubscribe(deviceTopic(deviceId, 'cmd'));
  }

  /**
   * Remember across restarts which devices this plugin registered.
   *
   * Call once at startup, before registering anything. The plugin id is
   * inserted into the filename, so plugins sharing a config directory cannot
   * share a snapshot and retire each other's devices.
   *
   * Without this, {@link PluginBase#reconcileDevices} can only see devices
   * registered in the *current* process, so anything dropped while the plugin
   * was down lingers in homeCore forever.
   *
   * @param {string} p - Typically `<configDir>/.published-device-ids.json`.
   */
  enableDevicePersistence(p) {
    this._devices.enablePersistence(scopedSnapshotPath(p, this.pluginId));
  }

  /**
   * Unregister every device this plugin knows about that is not in `live`.
   *
   * The "set what is live this cycle, let the SDK clean up the rest" workflow.
   * Combined with {@link PluginBase#enableDevicePersistence} it also retires
   * devices registered in earlier runs.
   *
   * **Only call this after a sync you trust.** On a partial fetch it will
   * unregister live devices behind a temporarily unreachable upstream. Track an
   * "everything succeeded" flag across your per-source loop and pass the live
   * set only when it holds.
   *
   * Ids in `live` that were never registered are reported in `unknownInLive`
   * and otherwise ignored — register them first if you meant to keep them.
   *
   * @param {Iterable<string>} live
   * @returns {{staleUnregistered: string[], unknownInLive: string[]}}
   */
  reconcileDevices(live) {
    const liveSet = live instanceof Set ? live : new Set(live);
    const known = this._devices.snapshot();
    const stale = [...known].filter((id) => !liveSet.has(id)).sort();
    const unknownInLive = [...liveSet].filter((id) => !known.has(id)).sort();

    const staleUnregistered = [];
    for (const deviceId of stale) {
      try {
        this.unregisterDevice(deviceId);
        staleUnregistered.push(deviceId);
      } catch (err) {
        // One failure must not stop the rest.
        console.warn(`[${this.pluginId}] failed to unregister stale device ${deviceId}: ${err.message}`);
      }
    }
    return { staleUnregistered, unknownInLive };
  }

  /**
   * Receive *state* updates for a device this plugin does not own.
   *
   * For cross-device consumers — a thermostat reading sensors that belong to
   * other plugins. Whole states arrive on {@link PluginBase#onState}, and the
   * partial updates most plugins send between them on
   * {@link PluginBase#onStatePartial}.
   *
   * The broker ACL has to allow it: such a plugin needs
   * `allow_sub = ["homecore/devices/+/+/state"]`, broader than a typical
   * plugin's.
   *
   * @param {string} deviceId
   * @throws {Error} for a `deviceId` that is not `<instance>.<local id>`.
   */
  subscribeState(deviceId) {
    requireDeviceId(deviceId);
    this._stateSubscriptions.add(deviceId);
    if (this._client) {
      this._client.subscribe(deviceTopic(deviceId, 'state'), { qos: 1 });
      this._client.subscribe(deviceTopic(deviceId, 'state/partial'), { qos: 1 });
    }
  }

  /** Stop receiving state for a device. */
  unsubscribeState(deviceId) {
    this._stateSubscriptions.delete(deviceId);
    if (this._client) {
      this._client.unsubscribe(deviceTopic(deviceId, 'state'));
      this._client.unsubscribe(deviceTopic(deviceId, 'state/partial'));
    }
  }

  /**
   * Publish a partial state update (QoS 1, not retained): only the keys
   * given. A `null` is kept as a null (a value the device can't read now);
   * to take keys out, send `removalPatch(names)`.
   *
   * Use this for high-frequency sensors that send diffs rather than full state.
   *
   * @param {string} deviceId - Canonical homeCore device identifier.
   * @param {object} patch    - Attributes to set in the current state.
   * @param {object} [options] - Optional publish metadata.
   * @param {object} [options.change] - `_hc.change` payload describing provenance.
   * @returns {boolean} Whether it was handed to the MQTT client; see {@link PluginBase#publishState}.
   */
  publishStatePartial(deviceId, patch, options = {}) {
    const topic   = deviceTopic(deviceId, 'state/partial');
    const payload = JSON.stringify(this._withStateChangeMetadata(patch, options.change));
    return this._publish(topic, payload, { retain: false, qos: 1 });
  }

  /**
   * Publish a state update that is the direct result of a homeCore command.
   *
   * This preserves `_hc.command` metadata as `_hc.change` so rules can tell the
   * resulting state update came from homeCore.
   *
   * @param {string} deviceId - Canonical homeCore device identifier.
   * @param {object} state - Attribute map to publish.
   * @param {object} commandPayload - Original homeCore command payload.
   * @param {string} [fallbackSource] - Source label if the command had no metadata.
   * @returns {boolean} Whether it was handed to the MQTT client; see {@link PluginBase#publishState}.
   */
  publishStateForCommand(deviceId, state, commandPayload, fallbackSource = this.pluginId) {
    return this.publishState(deviceId, state, {
      change: this.changeFromCommand(commandPayload, fallbackSource),
    });
  }

  /**
   * Publish a partial state update that is the direct result of a homeCore command.
   *
   * @param {string} deviceId - Canonical homeCore device identifier.
   * @param {object} patch - Merge-patch payload to publish.
   * @param {object} commandPayload - Original homeCore command payload.
   * @param {string} [fallbackSource] - Source label if the command had no metadata.
   * @returns {boolean} Whether it was handed to the MQTT client; see {@link PluginBase#publishState}.
   */
  publishStatePartialForCommand(deviceId, patch, commandPayload, fallbackSource = this.pluginId) {
    // Carries the command's id, so homeCore confirms that command.
    return this.publishStatePartial(deviceId, withCommandId(patch, commandPayload), {
      change: this.changeFromCommand(commandPayload, fallbackSource),
    });
  }

  /**
   * Publish an availability heartbeat (retained, QoS 1).
   *
   * @param {string}  deviceId  - Target device.
   * @param {boolean} available - `true` for online, `false` for offline.
   * @returns {boolean} Whether it was handed to the MQTT client; see {@link PluginBase#publishState}.
   */
  publishAvailability(deviceId, available) {
    const topic   = deviceTopic(deviceId, 'availability');
    const payload = available ? 'online' : 'offline';
    return this._publish(topic, payload, { retain: true, qos: 1 });
  }

  /**
   * Say which of the plugin's alerts are true of a device now — the whole
   * list; an empty one clears them. Each names a kind declared in
   * `Capabilities`' `alertKinds`; homeCore decides whether it is shown and
   * where it is sent.
   *
   * Retained, and said again on every reconnect, so set it when something
   * changes, not on a timer.
   *
   * @param {string} deviceId
   * @param {PluginAlert[]} alerts
   * @returns {boolean} Whether it was handed to the MQTT client; see {@link PluginBase#publishState}.
   */
  setAlerts(deviceId, alerts) {
    return this._publishAlerts(deviceTopic(deviceId, 'alerts'), alerts);
  }

  /**
   * The same as {@link PluginBase#setAlerts} for the plugin's alerts about
   * itself — a login that expired, a bridge that needs its button pressed.
   *
   * @param {PluginAlert[]} alerts
   * @returns {boolean} Whether it was handed to the MQTT client; see {@link PluginBase#publishState}.
   */
  setPluginAlerts(alerts) {
    return this._publishAlerts(`homecore/plugins/${this.pluginId}/alerts`, alerts);
  }

  _publishAlerts(topic, alerts) {
    const list = alerts || [];
    const payload = JSON.stringify(list);
    // Refused for its size, it is not held either: it would be refused
    // again, and logged again, at every connection.
    const sent = this._publish(topic, payload, { retain: true, qos: 1 });
    if (list.length === 0) this._alerts.delete(topic);
    else if (unsent.fits(topic, payload, 1)) this._alerts.set(topic, payload);
    else this._alerts.delete(topic);
    return sent;
  }

  /** Say the held alerts again: a restarted core's broker has forgotten them. */
  _republishAlerts() {
    for (const [topic, payload] of this._alerts) {
      this._publish(topic, payload, { retain: true, qos: 1 });
    }
  }

  /**
   * Publish plugin status to ``homecore/plugins/{pluginId}/status`` (retained).
   *
   * @param {string} status - One of ``"active"``, ``"degraded"``, ``"offline"``.
   * @returns {boolean} Whether it was handed to the MQTT client; see {@link PluginBase#publishState}.
   */
  publishPluginStatus(status) {
    const topic = `homecore/plugins/${this.pluginId}/status`;
    return this._publish(topic, status, { retain: true, qos: 1 });
  }

  /**
   * Register a device with all optional fields.
   *
   * @param {string} deviceId        - Stable unique device identifier.
   * @param {string} name            - Human-readable label.
   * @param {object} [opts]          - Optional registration fields.
   * @param {string} [opts.deviceType]    - Type name from the device-type catalog.
   * @param {string} [opts.area]          - Room/zone assignment.
   * @param {object} [opts.capabilities]  - JSON Schema object for device attributes.
   * @throws {Error} for a `deviceId` that is not `<instance>.<local id>`;
   *   nothing is sent.
   * @returns {boolean} Whether it was handed to the MQTT client; see {@link PluginBase#publishState}.
   */
  registerDeviceFull(deviceId, name, { deviceType, area, capabilities, previousId } = {}) {
    requireDeviceId(deviceId);
    if (previousId !== undefined) {
      // homeCore no longer renames a device from an id it had before.
      console.warn(
        `[${this.pluginId}] registerDeviceFull: previousId is no longer supported and was not sent (${deviceId})`,
      );
    }
    const topic = `homecore/plugins/${this.pluginId}/register`;
    const msg = { device_id: deviceId, plugin_id: this.pluginId, name };
    if (deviceType !== undefined) msg.device_type = deviceType;
    if (area !== undefined) msg.area = area;
    if (capabilities !== undefined) msg.capabilities = capabilities;
    const sent = this._publish(topic, JSON.stringify(msg), { qos: 1 });
    this._trackDevice(deviceId);
    return sent;
  }

  /**
   * Publish a device capability schema (retained, QoS 1).
   *
   * @param {string} deviceId - Canonical homeCore device identifier.
   * @param {object} schema   - Capability schema object.
   * @returns {boolean} Whether it was handed to the MQTT client; see {@link PluginBase#publishState}.
   */
  registerDeviceSchema(deviceId, schema) {
    const topic = deviceTopic(deviceId, 'schema');
    return this._publish(topic, JSON.stringify(schema), { retain: true, qos: 1 });
  }

  /**
   * Publish a structured event (QoS 1, not retained).
   *
   * @param {string} eventType - Event type identifier.
   * @param {object} payload   - Event payload.
   * @returns {boolean} Whether it was handed to the MQTT client; see {@link PluginBase#publishState}.
   */
  publishEvent(eventType, payload) {
    const topic = `homecore/events/${eventType}`;
    return this._publish(topic, JSON.stringify(payload), { qos: 1 });
  }

  /**
   * Say how a command to `deviceId` went, once you have acted on it.
   *
   * Publishes `{ok, code?, message?, command_id?}` to the device's
   * `cmd/result` topic (QoS 1, not retained). Pass the `command` answered (or
   * its `commandId`, read with `commandId()` before queuing it): homeCore then
   * settles exactly that command, and ignores an answer for one it no longer
   * waits on. Without either, homeCore settles the oldest command to the
   * device it still waits on, which a late answer can get wrong.
   * `ok: false` marks the command failed, with
   * `message` shown to the operator; `ok: true` confirms it even when the
   * device's state did not change. Optional — a state update after the
   * command also confirms it.
   *
   * @param {string} deviceId
   * @param {boolean} ok
   * @param {object} [opts]
   * @param {string} [opts.code]    - Short machine-readable reason, e.g. 'unreachable'.
   * @param {string} [opts.message] - Plain-language explanation for the operator.
   * @param {object} [opts.command]   - The command payload answered.
   * @param {string} [opts.commandId] - The answered command's id, if the command is gone.
   * @returns {boolean} Whether it was handed to the MQTT client; see {@link PluginBase#publishState}.
   */
  publishCommandResult(deviceId, ok, opts) {
    const { code = null, message = null, command = null } = opts || {};
    const id = (opts && opts.commandId) ?? commandId(command);
    const result = { ok: Boolean(ok) };
    if (code != null) result.code = code;
    if (message != null) result.message = message;
    if (id != null) result.command_id = id;
    return this._publish(deviceTopic(deviceId, 'cmd/result'), JSON.stringify(result), { qos: 1, retain: false });
  }

  /**
   * Count a command this plugin received but could not queue or handle.
   *
   * Call it wherever a command is thrown away — a full queue, a device that
   * isn't ready — so the heartbeat's `dropped_commands` tells the operator
   * commands are being lost. The SDK calls it itself when onCommand throws or
   * its promise rejects.
   *
   * @returns {number} The new total.
   */
  droppedCommand() {
    this._droppedCommands += 1;
    return this._droppedCommands;
  }

  /** Commands dropped since the process started. */
  get droppedCommands() { return this._droppedCommands; }

  /** Accepted broker connections since the process started (1 = never reconnected). */
  get connects() { return this._connection.connects; }

  /**
   * Connections that ended within 5 s of being accepted — most likely knocked
   * off by another client using this plugin's id.
   */
  get replaced() { return this._connection.replaced; }

  /**
   * Set one entry of the heartbeat's `diagnostics` (`null` or `undefined`
   * removes it).
   *
   * Free-form, plugin-specific facts that help someone troubleshoot from a
   * distance: when the plugin last heard from its hub, whether its event
   * stream is up. homeCore passes them through unchanged and shows them on
   * the plugin's page. Values must be JSON-serialisable. They go out with the
   * next heartbeat.
   */
  setDiagnostic(key, value) {
    if (value == null) delete this._diagnostics[key];
    else this._diagnostics[key] = value;
  }

  /** Replace the whole `diagnostics` object. */
  setDiagnostics(diagnostics) {
    this._diagnostics = { ...(diagnostics || {}) };
  }

  /** A copy of what the next heartbeat will carry as `diagnostics`. */
  get diagnostics() { return { ...this._diagnostics }; }

  /**
   * Enable the management protocol (heartbeat + command handling).
   *
   * @param {object} [opts]
   * @param {number} [opts.intervalSecs=60] - Heartbeat interval in seconds.
   * @param {string|null} [opts.version=null] - Plugin version string.
   * @param {string|null} [opts.configPath=null] - Path to config file for get/set_config.
   */
  enableManagement({
    intervalSecs = 60, version = null, configPath = null, capabilities = null,
  } = {}) {
    this._managementEnabled = true;
    this._version = version;
    this._configPath = configPath;
    if (capabilities) {
      capabilities.pluginId = this.pluginId;
      this._capabilities = capabilities;
    }

    if (this._client) {
      this._client.subscribe(`homecore/plugins/${this.pluginId}/manage/cmd`, { qos: 1 });
    }
    this._publishCapabilities();

    // onConnect runs on every reconnect, and the README says to call this
    // from there: replace the timer rather than adding one per reconnect.
    if (this._heartbeatTimer) clearInterval(this._heartbeatTimer);
    this._heartbeatTimer = setInterval(
      () => this._publishHeartbeat(),
      intervalSecs * 1000,
    );
    // Do not hold the process open on the heartbeat alone.
    if (this._heartbeatTimer.unref) this._heartbeatTimer.unref();
    this._publishHeartbeat();
  }

  /**
   * Publish one heartbeat now. Not while the client says it has no
   * connection: a heartbeat says the plugin is alive now, and an old one sent
   * later says nothing. One goes out as soon as it is connected again.
   */
  _publishHeartbeat(stopping = false) {
    // Once stop() has begun, only the stopping heartbeat goes out: one after
    // the plugin's goodbye would say it is running again.
    if ((this._stopping || this._stopBegun) && !stopping) return false;
    this._beatSinceConnect = true;
    // Let a quiet spell clear connection_replaced before it is reported.
    this._connection.tick();
    if (this._client && this._client.connected === false) return false;
    const topic = `homecore/plugins/${this.pluginId}/heartbeat`;
    const beat = (notices) => JSON.stringify({
      timestamp: new Date().toISOString(),
      version: this._version,
      sdk_version: SDK_VERSION,
      protocol_version: PROTOCOL_VERSION,
      uptime_secs: Math.floor((Date.now() - this._startedAt) / 1000),
      device_count: this._devices.size,
      // Full current set every beat. Core replaces rather than merges, so a
      // cleared condition disappears on its own and nothing expires.
      notices,
      // Who this is, so two copies of one plugin can be told apart.
      instance_id: connection.INSTANCE_ID,
      pid: process.pid,
      connects: this._connection.connects,
      replaced: this._connection.replaced,
      dropped_commands: this._droppedCommands,
      // Left out when there is nothing to say, as the Rust SDK does.
      ...(Object.keys(this._diagnostics).length ? { diagnostics: this.diagnostics } : {}),
      // Only in the last heartbeat of a plugin that is stopping.
      ...(stopping ? { stopping: true } : {}),
    });
    let payload = beat(this.notices.toWire());
    // A heartbeat carries every notice the plugin has raised, so enough long
    // ones make it too large. Said once when it stops fitting and once when
    // it fits again, not at every beat.
    const fits = unsent.fits(topic, payload, 1);
    if (!fits && !this._heartbeatTooLarge) {
      console.error(
        `[${this.pluginId}] Not sending a heartbeat of ${unsent.publishSize(topic, unsent.byteLength(payload))} `
        + `bytes on ${topic}: homeCore's broker accepts at most ${MAX_PUBLISH_BYTES}, and a larger `
        + "one would cost the connection. The plugin's notices are what make it this large; "
        + "heartbeats go out without them, so homeCore shows none of this plugin's notices, "
        + 'until they fit again',
      );
    } else if (fits && this._heartbeatTooLarge) {
      console.info(
        `[${this.pluginId}] Heartbeats on ${topic} fit in a message again and carry the `
        + "plugin's notices as before",
      );
    }
    this._heartbeatTooLarge = !fits;
    // Without its notices, so homeCore still hears the plugin is alive: no
    // heartbeat at all reads as a dead plugin.
    if (!fits) payload = beat([]);
    return this._publish(topic, payload, { qos: 1 });
  }

  /**
   * The last heartbeat, saying this copy is stopping, sent before it marks
   * its devices and itself offline. homeCore forgets the copy at once and,
   * with another copy of the plugin still running, leaves the plugin and its
   * devices as they are. Never throws
   * and never waits: the stop goes on without it.
   */
  _publishStoppingHeartbeat() {
    // No heartbeats from this plugin, so none to end them.
    if (!this._managementEnabled) return;
    if (!this._client || this._client.connected === false) {
      console.info(
        `[${this.pluginId}] Did not send its last heartbeat, the one that says it is stopping: `
        + "it has no connection to homeCore's broker. It stops anyway",
      );
      return;
    }
    let sent = false;
    let why = 'it was not taken by the MQTT client';
    try {
      sent = this._publishHeartbeat(true);
    } catch (err) {
      why = err && err.message;
    }
    if (!sent) {
      console.error(
        `[${this.pluginId}] Could not send its last heartbeat, the one that says it is stopping: `
        + `${why}. It stops anyway; homeCore takes the offline that follows as the whole plugin stopping`,
      );
    }
  }

  /**
   * Publish the action manifest, retained.
   *
   * Retained because homeCore may start, or restart, after this plugin —
   * otherwise a late-joining core never learns the plugin has actions.
   */
  _publishCapabilities() {
    // A plugin with screens but no actions still needs the manifest: the `ui`
    // rides on it.
    if (!this._capabilities && !this._ui) return;
    const caps = this._capabilities || new Capabilities();
    caps.pluginId = this.pluginId;
    const manifest = caps.toJSON();
    if (this._ui) manifest.ui = this._ui.toJSON();
    this._publish(
      `homecore/plugins/${this.pluginId}/capabilities`,
      JSON.stringify(manifest),
      { qos: 1, retain: true },
    );
  }

  /**
   * Carry and serve the plugin's own screens: the built UI folder `dir` (its
   * `manifest.json` says where each component goes).
   *
   * They are declared on the manifest under `version` — the plugin's — with a
   * hash of the files as their `build`, and served from `dir` when homeCore
   * asks; homeCore passes them through to the app and keeps none.
   *
   * A folder that isn't there, or offers nothing, is said in the log and
   * skipped — the app then shows its generic screens. Returns the plugin, so
   * it chains:
   *
   *     const dir = ui.findDir(__dirname);
   *     if (dir) this.withUiDir(dir, require('./package.json').version);
   *
   * @param {string} dir
   * @param {string} version - The plugin's version.
   * @returns {this}
   */
  withUiDir(dir, version) {
    let loaded;
    try {
      loaded = ui.load(dir, String(version));
    } catch (err) {
      console.warn(`[${this.pluginId}] No plugin UI offered (${dir}): ${err.message}`);
      return this;
    }
    console.info(`[${this.pluginId}] Serving the plugin's own UI from ${dir} (build ${loaded.build})`);
    this._ui = loaded;
    this._uiDir = dir;
    if (this._managementEnabled) this._publishCapabilities();
    return this;
  }

  /** A piece of one of the UI's files, for homeCore to pass on. */
  _handleUiFile(cmd, requestId) {
    if (!this._uiDir) {
      this._respond(requestId, { error: 'no such file: this plugin serves no UI' });
      return;
    }
    // As serde_json's as_u64 reads them for the Rust SDK.
    const u64 = (v, d) => (Number.isInteger(v) && v >= 0 ? v : d);
    const file = typeof cmd.file === 'string' ? cmd.file : '';
    const offset = u64(cmd.offset, 0);
    const max = Math.min(Math.max(u64(cmd.max, 128 * 1024), 1), 160 * 1024);
    let got;
    try {
      got = ui.piece(this._uiDir, file, offset, max);
    } catch (err) {
      this._respond(requestId, { error: err.message });
      return;
    }
    this._respond(requestId, { extra: { data: got.data.toString('base64'), done: got.done } });
  }

  /**
   * Push a heartbeat as soon as the notice set changes.
   *
   * Notices ride on the heartbeat, so without this a condition raised just
   * after startup would not reach the UI until the next beat — up to
   * `intervalSecs` of the operator looking at a plugin that seems fine.
   */
  _onNoticesChanged() {
    if (this._managementEnabled && this._client) this._publishHeartbeat();
  }

  /**
   * A device joined or left the set: owe homeCore a heartbeat soon.
   *
   * The device count rides on the heartbeat, so without this homeCore works
   * from the old count until the next regular beat, up to `intervalSecs`
   * later. One beat per burst: 2 s after the last change, 5 s after the first
   * at the latest.
   */
  _onDevicesChanged() {
    // Not before management is on (enableManagement beats at once, with the
    // count as it is then), and not once the plugin is stopping.
    if (!this._managementEnabled || !this._client || this._stopping) return;
    const now = performance.now();
    if (this._deviceBeatFirst === null) this._deviceBeatFirst = now;
    const due = Math.min(
      now + DEVICE_CHANGE_QUIET_MS,
      this._deviceBeatFirst + DEVICE_CHANGE_MAX_WAIT_MS,
    );
    if (this._deviceBeatTimer) clearTimeout(this._deviceBeatTimer);
    this._deviceBeatTimer = setTimeout(() => this._deviceBeatDue(), Math.max(due - now, 0));
    // Do not hold the process open on a heartbeat.
    if (this._deviceBeatTimer.unref) this._deviceBeatTimer.unref();
  }

  /** The timer fired: send the owed heartbeat. */
  _deviceBeatDue() {
    this._deviceBeatTimer = null;
    this._deviceBeatFirst = null;
    if (this._stopping) return;
    try {
      // Makes none while the client has no connection: the connect handler
      // sends one on the next connection, with the count as it is then.
      this._publishHeartbeat();
    } catch (err) {
      console.error(
        `[${this.pluginId}] Could not send the heartbeat that follows a change to its devices: `
        + `${err && err.message}. homeCore keeps the old device count until the next regular heartbeat`,
      );
    }
  }

  /** Drop the owed heartbeat, if any. Called when the plugin stops. */
  _cancelDeviceBeat() {
    if (this._deviceBeatTimer) clearTimeout(this._deviceBeatTimer);
    this._deviceBeatTimer = null;
    this._deviceBeatFirst = null;
  }

  /**
   * Enable log forwarding to MQTT.
   *
   * @param {string} [minLevel='info'] - Minimum level to forward.
   */
  enableLogForwarding(minLevel = 'info') {
    this._logForwardEnabled = true;
    this._logForwardLevel = minLevel;
  }

  /**
   * The log level an operator last set from homeCore (`set_log_level`), or
   * `null` if none has been set. Once set, it is the forwarding threshold in
   * place of `enableLogForwarding`'s `minLevel`.
   *
   * @type {string|null}
   */
  get logLevel() { return this._logLevel; }

  /**
   * Forward a log line to MQTT (QoS 0, not retained).
   *
   * @param {string} level   - Log level (error, warn, info, debug, trace).
   * @param {string} message - Log message.
   * @param {object|null} [fields=null] - Optional structured fields.
   */
  forwardLog(level, message, fields = null) {
    if (!this._logForwardEnabled) return;
    const threshold = this._logLevel || this._logForwardLevel;
    if (PluginBase._logLevelValue(level) < PluginBase._logLevelValue(threshold)) return;
    // With no connection a line has nowhere to go, and mqtt.js would keep
    // every one until there is a connection again, however long that takes.
    // The plugin's own output has them.
    if (this._client && this._client.connected === false) return;
    const line = {
      timestamp: new Date().toISOString(),
      level: level.toUpperCase(),
      target: this.pluginId,
      message,
      fields: fields || null,
    };
    const topic = `homecore/plugins/${this.pluginId}/logs`;
    let payload = JSON.stringify(line);
    if (!unsent.fits(topic, payload, 0)) {
      // A line too large for homeCore's broker (a whole response body, say)
      // is cut: the start of its message, without its fields, and a note of
      // how large it was. Nothing is logged about it; the note is the record.
      const size = unsent.publishSize(topic, unsent.byteLength(payload), 0);
      const start = Array.from(String(message)).slice(0, CUT_LOG_MESSAGE_CHARS).join('');
      line.message = `${start}… (cut: this log line was ${size} bytes, more than the `
        + `${MAX_PUBLISH_BYTES} homeCore's broker accepts; the plugin's own output has all of it)`;
      line.fields = null;
      payload = JSON.stringify(line);
    }
    this._publish(topic, payload, { qos: 0 });
  }

  /** Convenience: forward an info log. */
  logInfo(msg, fields) { this.forwardLog('info', msg, fields); }
  /** Convenience: forward a warn log. */
  logWarn(msg, fields) { this.forwardLog('warn', msg, fields); }
  /** Convenience: forward an error log. */
  logError(msg, fields) { this.forwardLog('error', msg, fields); }
  /** Convenience: forward a debug log. */
  logDebug(msg, fields) { this.forwardLog('debug', msg, fields); }

  /**
   * The REST access homeCore granted, or `null` until it arrives.
   *
   * Only a plugin whose manifest declares `apiScopes` (see
   * {@link Capabilities}) is sent one.
   *
   * @type {ApiAccess|null}
   */
  get apiAccess() { return this._apiAccess; }

  /**
   * Resolves once homeCore has sent REST access, or after `timeoutMs`.
   *
   * @param {number} [timeoutMs] - Give up after this long. Omit to wait for
   *   as long as it takes.
   * @returns {Promise<ApiAccess|null>} The access, or `null` on timeout.
   */
  waitForApiAccess(timeoutMs = null) {
    if (this._apiAccess) return Promise.resolve(this._apiAccess);
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      if (timeoutMs != null) {
        waiter.timer = setTimeout(() => {
          const i = this._apiAccessWaiters.indexOf(waiter);
          if (i >= 0) this._apiAccessWaiters.splice(i, 1);
          resolve(this._apiAccess);
        }, timeoutMs);
        // Do not hold the process open just to wait on core.
        if (waiter.timer.unref) waiter.timer.unref();
      }
      this._apiAccessWaiters.push(waiter);
    });
  }

  // ---------------------------------------------------------------------------
  // Subclass hooks
  // ---------------------------------------------------------------------------

  /**
   * Called when a command message arrives for one of this plugin's devices.
   * Subclasses must implement this method.
   *
   * @param {string} deviceId - The target device.
   * @param {object} payload  - Decoded JSON command payload.
   */
  onCommand(deviceId, payload) {
    throw new Error(`${this.constructor.name} must implement onCommand(deviceId, payload)`);
  }

  /**
   * Called once the broker connection is up.
   *
   * Register your devices here rather than in the constructor, so a reconnect
   * re-registers them. Call {@link PluginBase#enableManagement} here too.
   */
  onConnect() {}

  /**
   * Handle a capability action you declared in the manifest.
   *
   * Return an object for an immediate action — or a promise of one. For a
   * streaming action, `ctx` is a {@link StreamContext}: report through it and
   * return nothing.
   *
   * Returning `null`/`undefined` from an *immediate* action tells the SDK you
   * do not recognise the id, and it answers with `unknown action`.
   *
   * **Who called.** homeCore says who made each request:
   * `{ uid, username, role, scopes, kind }`, where `kind` is `user`,
   * `api_key`, `local_admin` or `whitelist`. It arrives as the fourth
   * argument, and a streaming action can also read it as `ctx.caller`.
   * Handlers written with three parameters keep working; they just do not
   * hear who called.
   *
   * @param {string} action - The action id.
   * @param {object} params - Everything the command carried but the envelope
   *   and the caller.
   * @param {StreamContext|null} ctx - Present only for streaming actions.
   * @param {object|null} [caller] - Who made the request, or `null` when the
   *   homeCore that sent it is too old to say.
   * @returns {object|Promise<object>|null}
   */
  onAction(action, params, ctx, caller) { return null; }

  /**
   * homeCore has sent this plugin REST access: its API base `url` (already
   * ending in `/api/v1`, with no trailing slash), a bearer `key`, and the
   * `scopes` the key carries.
   *
   * Arrives after every start (the key is reminted each time, and the old one
   * revoked), so replace whatever client you built from the last one. The
   * default does nothing; {@link PluginBase#apiAccess} holds the same values
   * either way.
   *
   * @param {string} url
   * @param {string} key
   * @param {string[]} scopes
   */
  onApiAccess(url, key, scopes) {}

  /**
   * A device you subscribed to with {@link PluginBase#subscribeState} changed.
   *
   * Only for cross-device consumers. Devices this plugin owns arrive through
   * {@link PluginBase#onCommand} instead.
   *
   * `retained` is true when this is the broker's stored copy, delivered
   * because this plugin (re)subscribed — at start or after a reconnect —
   * rather than because the device has just reported. A retained state can be
   * hours old, so a consumer that judges how fresh a reading is should not
   * take its arrival as a new report. A callback written with two parameters
   * ignores it.
   *
   * @param {string} deviceId
   * @param {object} state
   * @param {boolean} retained - The MQTT retain flag of the message.
   */
  onState(deviceId, state, retained) {}

  /**
   * Part of the state of a device you subscribed to with
   * {@link PluginBase#subscribeState} changed: only the keys given.
   *
   * Apply it to the last whole state {@link PluginBase#onState} gave. A key
   * whose value is `null` is still there, with no value; keys listed in
   * `patch._hc.remove` are gone (see `removalPatch`), and `_hc` is never an
   * attribute. Partials are not retained: on (re)subscribing only the whole
   * state comes back, so a consumer that needs the current value at once
   * reads it from homeCore's API.
   *
   * @param {string} deviceId
   * @param {object} patch
   */
  onStatePartial(deviceId, patch) {}

  /**
   * Accept a structured `set_config` payload.
   *
   * homeCore sends config as raw text when the operator edits TOML directly,
   * and as an object when your plugin declared a `configSchema` and the UI
   * rendered a form. The SDK writes the text form verbatim; it cannot turn an
   * object into TOML for you, so override this if you declare a schema.
   *
   * @param {object} config - The structured config.
   * @returns {boolean} true if you handled and persisted it.
   */
  onSetConfig(config) { return false; }

  /**
   * Called when an operator changes this plugin's log level from homeCore.
   *
   * The SDK already applies `level` to log forwarding. Override this to apply
   * it to your own logger too (pino, winston, a console wrapper).
   *
   * @param {string} level - One of trace, debug, info, warn, error.
   */
  onLogLevel(level) {}

  /**
   * Called once when the plugin is stopping, before it says goodbye.
   *
   * Leave what you control safe here (turn off a heater you were running,
   * close a session). May return a promise; it gets 1 second, since homeCore
   * kills a plugin 2 seconds after asking it to stop. Your devices are marked
   * offline after it settles.
   *
   * @returns {void|Promise<void>}
   */
  onStop() {}

  /**
   * Stop: run {@link PluginBase#onStop}, mark every registered device offline,
   * report the plugin offline, and disconnect once those are sent.
   *
   * Called on SIGTERM (how homeCore and a plugin runtime stop a plugin) and on
   * Ctrl-C, which then exit the process, so a stopped plugin's devices read
   * offline at once rather than showing their last state as if nothing had
   * happened. Called directly, it leaves the process running. Safe to call
   * more than once: every call returns the same promise. A stopped plugin
   * cannot run() again; create a new instance.
   *
   * Resolves even when the broker is unreachable: the goodbye gets
   * END_LIMIT_MS to go out, then the connection is closed without it. The
   * plugin id is free again once it resolves.
   *
   * @returns {Promise<void>}
   */
  stop() {
    if (!this._stopping) this._stopping = this._stop();
    return this._stopping;
  }

  async _stop() {
    // Before anything else: no extra heartbeat once the plugin is stopping,
    // and none after it has said it is offline.
    this._cancelDeviceBeat();
    // First of all that is said: homeCore then takes the goodbyes below as
    // this copy's, not the plugin's, when another copy still runs. And from
    // here on no other heartbeat, also not from onStop itself.
    this._stopBegun = true;
    this._publishStoppingHeartbeat();
    let hook;
    try {
      hook = Promise.resolve(this.onStop());
    } catch (err) {
      hook = Promise.reject(err);
    }
    hook = hook.catch((err) => {
      console.error(`[${this.pluginId}] onStop failed; stopping anyway:`, err && err.message);
    });
    if (!(await stopping.within(hook, stopping.HOOK_LIMIT_MS))) {
      console.warn(`[${this.pluginId}] onStop took over a second; stopping anyway`);
    }
    if (this._heartbeatTimer) {
      clearInterval(this._heartbeatTimer);
      this._heartbeatTimer = null;
    }
    const ids = [...this._devices].sort();
    for (const deviceId of ids) this.publishAvailability(deviceId, false);
    this.publishPluginStatus('offline');
    console.log(`[${this.pluginId}] Stopping; ${ids.length} device(s) offline`);
    stopping.forget(this);
    const client = this._client;
    try {
      if (client) await this._end(client);
    } finally {
      this._releaseClaim();
    }
  }

  /**
   * Close `client`: gracefully, so what was queued goes out before the
   * DISCONNECT, but no longer than END_LIMIT_MS. mqtt.js's graceful end waits
   * until every queued QoS 1 message is acknowledged and stops reconnecting
   * meanwhile, so against an unreachable broker it never finishes.
   */
  async _end(client) {
    const graceful = new Promise((resolve) => client.end(false, {}, () => resolve()));
    if (await stopping.within(graceful, END_LIMIT_MS)) return;
    console.warn(
      `[${this.pluginId}] The broker did not take the goodbye within ${END_LIMIT_MS} ms; `
      + 'closing the connection without it',
    );
    // mqtt.js ignores a second end() while the first is pending. Drop the
    // first's wait for the queue to empty and force the close.
    if (typeof client.removeAllListeners === 'function') client.removeAllListeners('outgoingEmpty');
    client.disconnecting = false;
    const forced = new Promise((resolve) => client.end(true, {}, () => resolve()));
    await stopping.within(forced, END_LIMIT_MS);
  }

  /** Give back the id run() claimed, if it did. */
  _releaseClaim() {
    if (!this._claim) return;
    connection.releaseId(this.pluginId, this._claim.host, this._claim.port);
    this._claim = null;
  }

  /**
   * Extract a homeCore change record from an inbound command payload.
   *
   * @param {object} commandPayload - Decoded JSON command payload.
   * @returns {object|null}
   */
  extractCommandChange(commandPayload) {
    if (!commandPayload || typeof commandPayload !== 'object' || Array.isArray(commandPayload)) {
      return null;
    }
    const hc = commandPayload._hc;
    if (!hc || typeof hc !== 'object' || Array.isArray(hc)) {
      return null;
    }
    const change = hc.command;
    if (!change || typeof change !== 'object' || Array.isArray(change)) {
      return null;
    }
    return { ...change };
  }

  /**
   * Resolve a command payload into a concrete homeCore-originated change record.
   *
   * @param {object} commandPayload - Decoded JSON command payload.
   * @param {string} [fallbackSource] - Source label if the command had no metadata.
   * @returns {object}
   */
  changeFromCommand(commandPayload, fallbackSource = this.pluginId) {
    return this.extractCommandChange(commandPayload) || {
      changed_at: new Date().toISOString(),
      kind: 'homecore',
      source: fallbackSource,
    };
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  /**
   * Connect to the broker and start the event loop.
   * Returns the underlying mqtt.js client for advanced use.
   *
   * Throws DuplicatePluginError when this process already has a connection
   * with this plugin id to the same broker (host and port) — this plugin's
   * own included, so calling run() twice is refused rather than creating a
   * second client. Two clients with one id knock each other off the broker
   * every few seconds. The id is free again once stop() has finished.
   *
   * A plugin runs once: after stop() this throws; create a new instance.
   *
   * @returns {import('mqtt').MqttClient}
   */
  run() {
    if (this._stopping) {
      throw new Error(
        `Plugin ${this.pluginId} has been stopped and cannot run again; `
        + 'create a new instance to run it again.',
      );
    }
    connection.claimId(this.pluginId, this.brokerHost, this.brokerPort);
    this._claim = { host: this.brokerHost, port: this.brokerPort };
    supervised.watch(this.pluginId);
    stopping.watch(this);
    const url = `mqtt://${this.brokerHost}:${this.brokerPort}`;
    const opts = {
      clientId: this.pluginId,
      clean: true,
      reconnectPeriod: RECONNECT_PERIOD_MS,
      // Keep trying after a refused login (slowly, see the 'error' handler)
      // rather than going quiet for good.
      reconnectOnConnackError: true,
      // What the broker says for this plugin when its connection ends without
      // a goodbye: the same retained "offline" on its status topic that
      // stop() publishes. Without it a plugin that was killed, crashed or
      // lost its network read as running, its devices online, until its
      // heartbeats were missed. The next heartbeat after it reconnects says
      // it is back.
      will: {
        topic: `homecore/plugins/${this.pluginId}/status`,
        payload: 'offline',
        qos: 1,
        retain: true,
      },
      // What a failed connection left unsent goes out on the next one. This
      // is mqtt.js's own store with limits: see lib/unsent.js.
      // Heartbeats are not held: see _publishHeartbeat.
      outgoingStore: new unsent.HeldStore(
        this.pluginId,
        (packet, err) => this._notSentAgain(packet, err),
        (topic) => topic === `homecore/plugins/${this.pluginId}/heartbeat`,
      ),
      ...(this.password ? { username: this.pluginId, password: this.password } : {}),
    };

    try {
      this._client = mqtt.connect(url, opts);
    } catch (err) {
      this._releaseClaim();
      throw err;
    }

    this._client.on('connect', () => {
      console.log(`[${this.pluginId}] Connected to ${url}`);
      this._connection.connected();
      if (this._client.options) this._client.options.reconnectPeriod = RECONNECT_PERIOD_MS;
      // Re-subscribe to the devices we already knew about. On a reconnect the
      // broker has forgotten our subscriptions, and onConnect may register the
      // same devices again — idempotent, but this covers lazy registration.
      for (const deviceId of this._devices) {
        this._client.subscribe(deviceTopic(deviceId, 'cmd'), { qos: 1 });
      }
      // Likewise the state subscriptions. mqtt.js resubscribes only what the
      // broker accepted, so without this a refused one would never be asked
      // for again, and the subscription_refused notice would clear on the
      // next connect while the plugin still hears nothing.
      for (const deviceId of this._stateSubscriptions) {
        this._client.subscribe(deviceTopic(deviceId, 'state'), { qos: 1 });
        this._client.subscribe(deviceTopic(deviceId, 'state/partial'), { qos: 1 });
      }
      this._republishAlerts();
      if (this._managementEnabled) {
        this._client.subscribe(`homecore/plugins/${this.pluginId}/manage/cmd`, { qos: 1 });
        this._publishCapabilities();
      }
      this._beatSinceConnect = false;
      try {
        this.onConnect();
      } catch (err) {
        // Thrown from here it reached mqtt.js's event emitter and could end
        // the process, for a mistake in one registration.
        console.error(
          `[${this.pluginId}] onConnect failed: ${err && err.stack ? err.stack : err}. `
          + 'The connection stays up; whatever onConnect had not yet done (devices not '
          + 'registered, management not enabled) is missing until the next connection',
        );
      } finally {
        // A heartbeat now, whether or not onConnect called enableManagement
        // again: after a failed connection the broker said this plugin was
        // offline (its Last Will), and homeCore should not wait out the
        // interval to hear it is back.
        if (this._managementEnabled && !this._beatSinceConnect) this._publishHeartbeat();
      }
    });

    this._client.on('message', (topic, message, packet) => {
      // A device's topics: `homecore/devices/{instance}/{local}/…`.
      const dt = parseDeviceTopic(topic);
      if (!dt && topic.startsWith('homecore/devices/')) {
        // Nothing this plugin subscribes to has another shape; a broker that
        // hands one over anyway is worth knowing about.
        console.warn(
          `[${this.pluginId}] ignoring a message on ${topic}: not a device topic `
          + '(homecore/devices/<instance>/<local id>/<kind>)',
        );
        return;
      }
      // Route a command for one of this plugin's devices → onCommand
      if (dt && dt.kind === 'cmd') {
        const deviceId = dt.deviceId;
        // Belt and braces alongside the per-device subscription: a broker that
        // hands us a topic we did not ask for must not turn into this plugin
        // acting on another plugin's device.
        if (!this._devices.has(deviceId)) return;
        let payload;
        try {
          payload = JSON.parse(message.toString());
        } catch {
          payload = { raw: message.toString() };
        }
        this._dispatchCommand(deviceId, payload);
        return;
      }

      // State of a device owned by someone else, for cross-device consumers.
      if (dt && dt.kind === 'state') {
        let state;
        try {
          state = JSON.parse(message.toString());
        } catch {
          return;
        }
        // The broker's retained copy (at subscribe or after a reconnect) can be
        // hours old; say so, so a consumer does not take it as a new report.
        if (state && typeof state === 'object') {
          this.onState(dt.deviceId, state, Boolean(packet && packet.retain));
        }
        return;
      }
      if (dt && dt.kind === 'state/partial') {
        let patch;
        try {
          patch = JSON.parse(message.toString());
        } catch {
          return;
        }
        if (patch && typeof patch === 'object' && !Array.isArray(patch)) {
          this.onStatePartial(dt.deviceId, patch);
        }
        return;
      }

      // Route management commands
      if (this._managementEnabled && topic === `homecore/plugins/${this.pluginId}/manage/cmd`) {
        this._handleManagementCmd(message);
      }
    });

    this._client.on('close', () => {
      // A close stop() asked for is not another client taking our place,
      // however soon after connecting it comes.
      if (this._connection.disconnected(Boolean(this._stopping))) {
        console.warn(
          `[${this.pluginId}] Disconnected within ${connection.REPLACED_WITHIN_MS / 1000}s of `
          + `connecting: another client with the id ${this.pluginId} may be taking this one's place`,
        );
      }
    });

    this._client.on('error', (err) => {
      console.error(`[${this.pluginId}] MQTT error:`, err.message);
      // A refused CONNACK carries its reason code (4/5 on 3.1.1, 0x80+ on v5).
      if (err && err.name === 'ErrorWithReasonCode' && typeof err.code === 'number') {
        const wait = this._connection.loginRefused(err.message);
        console.error(`[${this.pluginId}] The broker refused the login; retrying in ${wait / 1000}s`);
        // Keep trying, but not every second against a broker that will keep
        // saying no: 2 s doubling to a minute. Read when the next reconnect
        // is scheduled.
        if (this._client.options) this._client.options.reconnectPeriod = wait;
      } else if (this._client.options) {
        // Anything else (a broker that is down, a dropped socket) retries at
        // the usual pace, as the Rust SDK does; the refused streak runs on
        // until a login is accepted.
        this._client.options.reconnectPeriod = RECONNECT_PERIOD_MS;
      }
    });

    this._client.on('reconnect', () => {
      console.log(`[${this.pluginId}] Reconnecting…`);
    });

    // Read the broker's answer to every subscription on this client, mqtt.js's
    // own resubscription after a reconnect included.
    this._subscriptions.watch(this._client);

    // mqtt.js leaves Nagle's algorithm on (its TCP stream is a plain
    // net.createConnection), so a message sent while an earlier one is
    // unacknowledged waits for that ACK, which the broker delays up to 40 ms:
    // anything faster than about 20 messages a second goes out in late
    // batches. Each connection gets a new socket. mqtt.connect() has already
    // made the first; each later one is made just before its CONNECT goes out.
    const noDelay = () => {
      const stream = this._client.stream;
      if (stream && typeof stream.setNoDelay === 'function') stream.setNoDelay(true);
    };
    noDelay();
    this._client.on('packetsend', (packet) => {
      if (packet && packet.cmd === 'connect') noDelay();
    });

    return this._client;
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Hand a command to onCommand. One that throws, or whose promise rejects,
   * is logged and counted as dropped rather than taking the plugin down.
   */
  _dispatchCommand(deviceId, payload) {
    const dropped = (err) => {
      const total = this.droppedCommand();
      console.error(
        `[${this.pluginId}] onCommand failed for ${deviceId}; command dropped (${total} dropped so far):`,
        err && err.message,
      );
    };
    try {
      const result = this.onCommand(deviceId, payload);
      if (result && typeof result.then === 'function') result.then(undefined, dropped);
    } catch (err) {
      dropped(err);
    }
  }

  /**
   * Publish, unless the message is larger than homeCore's broker accepts.
   * The broker hangs up on a client that sends one, and mqtt.js sends it
   * again first thing on every reconnect, so one oversize report cost the
   * connection for good. Refused here it costs only itself, and is logged.
   *
   * @returns {boolean} Whether it was handed to the client.
   */
  _publish(topic, payload, opts = {}) {
    if (!this._client) {
      console.warn(`[${this.pluginId}] publish called before run(): topic=${topic}`);
      return false;
    }
    if (!this._fits(topic, payload, opts.qos)) return false;
    this._client.publish(topic, payload, opts, (err) => {
      if (!err) return;
      // Already logged by the store that dropped it.
      if (err instanceof unsent.NotSentAgain) return;
      // mqtt.js fails what it was asked to publish while it was still sending
      // the held messages of a connection that then closed. It would be lost.
      if (err.message === 'Connection closed' && !this._stopping) {
        this._publishAgain(topic, payload, opts);
        return;
      }
      console.error(`[${this.pluginId}] publish error on ${topic}:`, err.message);
    });
    return true;
  }

  /**
   * Whether a publish fits in a message (unsent.MAX_PUBLISH_BYTES). Says so,
   * naming the topic and the sizes, when it does not.
   */
  _fits(topic, payload, qos = 0) {
    if (unsent.fits(topic, payload, qos)) return true;
    const size = unsent.publishSize(topic, unsent.byteLength(payload), qos);
    console.error(
      `[${this.pluginId}] Not sending a message of ${size} bytes on ${topic}: homeCore's broker `
      + `accepts at most ${unsent.MAX_PUBLISH_BYTES}, and a larger one would cost the connection. `
      + 'It is dropped; the message must be made smaller',
    );
    return false;
  }

  /**
   * Publish what mqtt.js gave back with "Connection closed", in the order it
   * was made. After mqtt.js has finished handing them back: publishing from
   * inside its callback would be handed straight back again.
   */
  _publishAgain(topic, payload, opts) {
    this._again.push([topic, payload, opts]);
    if (this._again.length > 1) return;
    setImmediate(() => {
      const again = this._again;
      this._again = [];
      if (this._stopping) {
        console.warn(
          `[${this.pluginId}] ${again.length} message(s) made as the connection closed are not `
          + 'sent: the plugin is stopping',
        );
        return;
      }
      console.warn(
        `[${this.pluginId}] The connection closed before ${again.length} message(s) could be `
        + 'sent; they are held and sent on the next connection',
      );
      for (const [t, p, o] of again) this._publish(t, p, o);
    });
  }

  /**
   * The store dropped a held publish (lib/unsent.js, which has logged it):
   * let the client go of it too, and end its publish callback.
   */
  _notSentAgain(packet, err) {
    const outgoing = this._client && this._client.outgoing;
    const entry = outgoing && outgoing[packet.messageId];
    if (!entry) return;
    delete outgoing[packet.messageId];
    if (typeof entry.cb === 'function') entry.cb(err);
  }

  _handleManagementCmd(message) {
    let cmd;
    try {
      cmd = JSON.parse(message.toString());
    } catch {
      return;
    }
    const requestId = cmd.request_id;
    // A plugin handler that throws (onSetConfig, say) must still answer the
    // request, or core waits out its timeout, and must not escape into
    // mqtt.js's message handling.
    try {
      this._routeManagementCmd(cmd, requestId);
    } catch (err) {
      this._handlerFailed(cmd.action, requestId, err);
    }
  }

  /** Log a plugin handler's failure with its stack. */
  _logHandlerError(action, requestId, err) {
    console.error(
      `[${this.pluginId}] The handler for ${action} failed (request ${requestId}):`,
      err,
    );
  }

  /**
   * Log a plugin handler's failure, with its stack, and answer the request
   * with an error that names the action and carries the error's message, as
   * the Rust SDK does after a panic.
   */
  _handlerFailed(action, requestId, err) {
    this._logHandlerError(action, requestId, err);
    const message = (err instanceof Error ? err.message : String(err)).slice(0, 500);
    this._respond(requestId, { error: `the plugin failed while handling ${action}: ${message}` });
  }

  _routeManagementCmd(cmd, requestId) {
    switch (cmd.action) {
      case 'ping':
        this._respond(requestId);
        break;

      case 'ui_file':
        this._handleUiFile(cmd, requestId);
        break;

      // A piece of a file sent to an action (POST /plugins/{id}/upload/{action}).
      case 'upload_chunk': {
        const refused = upload.chunk(cmd);
        this._respond(requestId, refused ? { error: refused } : {});
        break;
      }

      case 'get_config':
        if (this._configPath) {
          try {
            // The key is `data`. Core reads resp["data"] and falls back to the
            // whole envelope when it is absent, so getting this wrong shows the
            // operator {request_id, status, ...} where the config should be.
            const data = fs.readFileSync(this._configPath, 'utf8');
            this._respond(requestId, { extra: { data } });
          } catch (err) {
            this._respond(requestId, { error: err.message });
          }
        } else {
          this._respond(requestId, { error: 'no config path configured' });
        }
        break;

      case 'set_config':
        this._handleSetConfig(cmd, requestId);
        break;

      case 'api_access':
        this._handleApiAccess(cmd, requestId);
        break;

      case 'cancel': {
        const ctx = this._activeStreams.get(cmd.target_request_id);
        if (!ctx) {
          this._respond(requestId, { error: 'no active stream for target_request_id' });
        } else {
          ctx._cancel();
          this._respond(requestId);
        }
        break;
      }

      case 'respond': {
        const ctx = this._activeStreams.get(cmd.target_request_id);
        if (!ctx) {
          this._respond(requestId, { error: 'no active awaiting_user stream for target_request_id' });
        } else {
          ctx._deliverResponse(cmd.response || {});
          this._respond(requestId);
        }
        break;
      }

      case 'set_log_level': {
        const level = PluginBase._normalizeLogLevel(cmd.level ?? 'info');
        if (!level) {
          this._respond(requestId, { error: `unknown level: ${cmd.level}` });
          break;
        }
        this._logLevel = level;
        try {
          this.onLogLevel(level);
        } catch (err) {
          console.error(`[${this.pluginId}] onLogLevel failed:`, err && err.message);
        }
        this._respond(requestId);
        break;
      }

      default:
        this._dispatchAction(cmd, requestId);
        break;
    }
  }

  /**
   * Write a `set_config` payload.
   *
   * Core sends a string when the operator edited raw TOML, and an object when
   * the plugin declared a configSchema and the UI rendered a form. The string
   * is written verbatim. An object needs TOML serialisation, which this SDK
   * does not do — {@link PluginBase#onSetConfig} is where a plugin that
   * declares a schema takes over.
   */
  _handleSetConfig(cmd, requestId) {
    if (!this._configPath) {
      this._respond(requestId, { error: 'no config path configured' });
      return;
    }
    let config = cmd.config;
    // Core forwards the request body when it has no top-level `config` key, so
    // the raw-TOML editor arrives as { raw: "<text>" } rather than a bare
    // string. Unwrap it — otherwise the verbatim path is unreachable for a
    // remote plugin and the operator's TOML is refused.
    if (config && typeof config === 'object' && typeof config.raw === 'string') {
      config = config.raw;
    }
    if (typeof config !== 'string') {
      if (this.onSetConfig(config)) {
        this._respond(requestId);
      } else {
        this._respond(requestId, {
          error: 'structured config received; override onSetConfig(config) to '
               + 'accept it, or edit the raw form instead',
        });
      }
      return;
    }
    // With the lock homeCore takes for its own edits of this file, and moved
    // into place whole: written straight over the file, this could land
    // between homeCore's read and its write and be undone, and a reader could
    // see half of it.
    try {
      const held = configFile.lockSync(this._configPath);
      try {
        configFile.write(this._configPath, config);
      } finally {
        held.release();
      }
      this._respond(requestId);
    } catch (err) {
      this._respond(requestId, { error: err.message });
    }
  }

  /**
   * Keep the REST access core sent and tell the plugin.
   *
   * Core sends the fields at the top level of the management payload; a
   * nested `params` object is accepted too.
   */
  _handleApiAccess(cmd, requestId) {
    const body = isPlainObject(cmd.params) ? cmd.params : cmd;
    const { url, key } = body;
    if (typeof url !== 'string' || !url || typeof key !== 'string' || !key) {
      this._respond(requestId, { error: 'api_access needs a url and a key' });
      return;
    }
    const scopes = Array.isArray(body.scopes) ? body.scopes.map(String) : [];
    const access = new ApiAccess({ url: url.replace(/\/+$/, ''), key, scopes });
    this._apiAccess = access;
    console.info(
      `[${this.pluginId}] homeCore granted REST access at ${access.url} (${scopes.length} scopes)`,
    );
    try {
      const hook = this.onApiAccess(access.url, key, scopes);
      if (hook && typeof hook.catch === 'function') {
        hook.catch((err) => {
          console.error(`[${this.pluginId}] onApiAccess failed:`, err);
        });
      }
    } catch (err) {
      // The grant is kept and answered ok, as the Rust SDK does when its
      // api_access hook panics.
      console.error(`[${this.pluginId}] onApiAccess failed:`, err);
    }
    const waiters = this._apiAccessWaiters;
    this._apiAccessWaiters = [];
    for (const waiter of waiters) {
      if (waiter.timer) clearTimeout(waiter.timer);
      waiter.resolve(access);
    }
    this._respond(requestId);
  }

  /** Route a management command that is not a built-in to {@link PluginBase#onAction}. */
  _dispatchAction(cmd, requestId) {
    const declared = this._capabilities
      ? this._capabilities.actions.find((a) => a.id === cmd.action)
      : undefined;

    // Params are everything that is not protocol envelope. `caller` is who
    // core verified made the request; it is never a param.
    const params = { ...cmd };
    delete params.action;
    delete params.request_id;
    delete params.target_request_id;
    delete params.caller;
    const caller = isPlainObject(cmd.caller) ? cmd.caller : null;

    // A file sent with it: the action reads it from file_path.
    let sentFile = null;
    if (params.upload) {
      sentFile = upload.pathFor(cmd);
      delete params.upload;
      if (!sentFile) {
        this._respond(requestId, { error: 'the file did not arrive whole' });
        return;
      }
      params.file_path = sentFile;
    }

    if (declared && declared.stream) {
      this._startStream(declared, requestId, params, caller, sentFile);
      return;
    }

    let result;
    try {
      // A handler written with three parameters ignores the fourth.
      result = this.onAction(cmd.action, params, null, caller);
    } catch (err) {
      upload.remove(sentFile);
      this._logHandlerError(cmd.action, requestId, err);
      this._respond(requestId, { error: `action failed: ${err.message || err}` });
      return;
    }

    Promise.resolve(result)
      .then(
        (value) => {
          // A result that cannot be sent (a BigInt, a cycle) is answered too,
          // rather than becoming an unhandled rejection with no reply.
          try {
            if (value == null) {
              this._respond(requestId, { error: `unknown action: ${cmd.action}` });
            } else {
              this._respond(requestId, { extra: value });
            }
          } catch (err) {
            this._handlerFailed(cmd.action, requestId, err);
          }
        },
        (err) => {
          this._logHandlerError(cmd.action, requestId, err);
          this._respond(requestId, { error: `action failed: ${err.message || err}` });
        },
      )
      .finally(() => upload.remove(sentFile));
  }

  /** Run a streaming action and answer `accepted` straight away. */
  _startStream(declared, requestId, params, caller = null, sentFile = null) {
    if (!requestId) {
      upload.remove(sentFile);
      this._respond('', { error: 'streaming action requires request_id' });
      return;
    }

    if (declared.concurrency === Concurrency.SINGLE) {
      for (const [rid, ctx] of this._activeStreams) {
        if (ctx.actionId === declared.id) {
          upload.remove(sentFile);
          this._respond(requestId, { status: 'busy', extra: { active_request_id: rid } });
          return;
        }
      }
    }

    const ctx = new StreamContext(this, requestId, declared.id, caller);
    this._activeStreams.set(requestId, ctx);

    // The handler may be async. Whatever happens, exactly one terminal stage
    // must land and the retained topic must be cleared.
    Promise.resolve()
      .then(() => this.onAction(declared.id, params, ctx, caller))
      .then(
        () => ctx._finalize(null),
        (err) => {
          console.error(
            `[${this.pluginId}] The streaming action ${declared.id} failed (request ${requestId}):`,
            err,
          );
          ctx._finalize(err);
        },
      )
      .catch((err) => {
        console.error(`[${this.pluginId}] Could not end the stream ${requestId}:`, err);
      })
      .finally(() => {
        this._activeStreams.delete(requestId);
        // The stream has ended: the file it was sent is done with.
        upload.remove(sentFile);
      });

    this._respond(requestId, { status: 'accepted', extra: { stream_topic: ctx.topic } });
  }

  _respond(requestId, { status = 'ok', error = null, extra = null } = {}) {
    const body = { request_id: requestId };
    if (error != null) {
      body.status = 'error';
      body.error = error;
    } else {
      body.status = status;
      if (extra) Object.assign(body, extra);
    }
    const topic = `homecore/plugins/${this.pluginId}/manage/response`;
    let payload = JSON.stringify(body);
    // Logs the topic and the sizes when it does not fit. Whoever asked gets
    // an error instead of waiting out their timeout.
    if (!this._fits(topic, payload, 1)) {
      payload = JSON.stringify({
        request_id: requestId,
        status: 'error',
        error: `the plugin's answer is ${unsent.byteLength(payload)} bytes, more than homeCore's `
          + `broker accepts (${MAX_PUBLISH_BYTES}); it was not sent`,
      });
    }
    this._publish(topic, payload, { qos: 1 });
  }

  /**
   * Record a device as ours and subscribe to its command topic.
   *
   * Registration and subscription are one step here on purpose. In the Rust SDK
   * they are separate calls, and forgetting the second is the classic
   * first-plugin bug: the device appears in homeCore, its state updates, and
   * every command silently goes nowhere.
   */
  _trackDevice(deviceId) {
    const isNew = !this._devices.has(deviceId);
    this._devices.add(deviceId);
    if (isNew && this._client) {
      this._client.subscribe(deviceTopic(deviceId, 'cmd'), { qos: 1 });
    }
  }

  /** `level` as one of trace/debug/info/warn/error, or null if it is none. */
  static _normalizeLogLevel(level) {
    if (typeof level !== 'string') return null;
    const name = level.toLowerCase();
    if (name === 'warning') return 'warn';
    return PluginBase._logLevelValue(name) ? name : null;
  }

  static _logLevelValue(level) {
    const map = { trace: 1, debug: 2, info: 3, warn: 4, error: 5 };
    return map[(level || '').toLowerCase()] || 0;
  }

  _withStateChangeMetadata(payload, change) {
    if (!change || !payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return payload;
    }
    const nextPayload = { ...payload };
    const nextHc = nextPayload._hc && typeof nextPayload._hc === 'object' && !Array.isArray(nextPayload._hc)
      ? { ...nextPayload._hc }
      : {};
    nextHc.change = { ...change };
    nextPayload._hc = nextHc;
    return nextPayload;
  }
}

/** A JSON object: not null, not an array. */
function isPlainObject(v) {
  return v != null && typeof v === 'object' && !Array.isArray(v);
}

module.exports = {
  // Plain names only, never `key: other.value`: Node finds a CommonJS
  // module's exports for `import { Action } from …` by reading this object
  // literal, and it stops at the first entry that is not a plain name
  // (0.4.12 lost every export after `instanceOf`). test/esm-exports.test.js.
  PluginBase,
  removalPatch,
  commandId,
  commandFields,
  COMMAND_METADATA_KEYS,
  // Device ids and their topics
  instanceOf,
  validInstance,
  validLocalId,
  splitDeviceId,
  deviceTopic,
  parseDeviceTopic,
  localId,
  deviceIdFor,
  DEVICE_TOPICS,
  LOCAL_ID_MAX,
  INSTANCE_MAX,
  // Notices
  PluginNotice,
  PluginNotices,
  NoticeLevel,
  // Alerts
  PluginAlert,
  PluginAlertKind,
  AlertAction,
  AlertActionTarget,
  AlertSeverity,
  // Capability actions
  Capabilities,
  Action,
  Concurrency,
  ItemOp,
  RequiresRole,
  // Streaming actions
  StreamContext,
  StreamTerminated,
  // REST access core grants the plugin
  ApiAccess,
  // The plugin's own screens
  ui,
  PluginUi,
  UiSlot,
  UiError,
  // Device persistence
  scopedSnapshotPath,
  // The lock and write for the plugin's own config file
  configFile,
  // Stopping with the homeCore that started it
  SUPERVISED_ENV,
  // Connection health
  DuplicatePluginError,
  INSTANCE_ID,
  // Versions reported in the heartbeat
  SDK_VERSION,
  PROTOCOL_VERSION,
  // The largest message homeCore's broker accepts
  MAX_PUBLISH_BYTES,
};
