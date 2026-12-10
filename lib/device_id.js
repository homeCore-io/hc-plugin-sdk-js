'use strict';

/**
 * Device ids, the plugin instance that provides each, and their topics.
 *
 * A device is `<instance>.<local id>`: the instance is the plugin that
 * provides it, as core named it at install (`hue`, `hue-2`, `core`); the local
 * id is the plugin's own, unique within the instance. Its topics are
 * `homecore/devices/<instance>/<local id>/…`, so the broker can tell from the
 * topic alone which plugin a device belongs to.
 *
 * The same rules as core's `hc-types::device_id`; keep the two in step.
 *
 * TRANSITION(plugin-identity): until the transition release ends, an id
 * without an instance (`hue_abc`) keeps the flat topics
 * (`homecore/devices/<device id>/…`). Goes when every plugin is on the new ids.
 */

/** The longest instance name. */
const INSTANCE_MAX = 32;
/** The longest local id. */
const LOCAL_ID_MAX = 64;

/**
 * What a device topic is for, after the device. The two-level ones come
 * first so a topic is matched against them before `state` or `cmd`.
 */
const DEVICE_TOPICS = Object.freeze([
  'state/partial',
  'cmd/result',
  'state',
  'availability',
  'schema',
  'alerts',
  'cmd',
]);

const INSTANCE_RE = /^[a-z][a-z0-9-]*$/;
const LOCAL_ID_RE = /^[a-z0-9][a-z0-9_-]*$/;

/**
 * The instance a plugin id names: `plugin.hue` → `hue`, `core.glue` and
 * `core.mode` → `core`; anything else as it is.
 *
 * @param {string} pluginId
 * @returns {string}
 */
function instanceOf(pluginId) {
  if (pluginId.startsWith('plugin.')) return pluginId.slice('plugin.'.length);
  if (pluginId === 'core' || pluginId.startsWith('core.')) return 'core';
  return pluginId;
}

/**
 * An instance name: `a-z 0-9 -`, starting with a letter, at most 32.
 *
 * @param {string} name
 * @returns {boolean}
 */
function validInstance(name) {
  return typeof name === 'string' && name.length <= INSTANCE_MAX && INSTANCE_RE.test(name);
}

/**
 * A local id: `a-z 0-9 _ -`, starting with a letter or digit, at most 64.
 * Safe as one topic level, in a URL path, a file name and a shell word as it is.
 *
 * @param {string} id
 * @returns {boolean}
 */
function validLocalId(id) {
  return typeof id === 'string' && id.length <= LOCAL_ID_MAX && LOCAL_ID_RE.test(id);
}

/**
 * A device id split at its first `.`: `[instance, localId]`, when both parts
 * are valid; otherwise null.
 *
 * @param {string} deviceId
 * @returns {[string, string]|null}
 */
function split(deviceId) {
  if (typeof deviceId !== 'string') return null;
  const dot = deviceId.indexOf('.');
  if (dot < 0) return null;
  const instance = deviceId.slice(0, dot);
  const local = deviceId.slice(dot + 1);
  return validInstance(instance) && validLocalId(local) ? [instance, local] : null;
}

/**
 * The topic for `kind` (one of {@link DEVICE_TOPICS}) of a device. A device id
 * with an instance (`hue.x`) is in its instance's branch
 * (`homecore/devices/hue/x/cmd`); an id from before instances is flat
 * (`homecore/devices/hue_x/cmd`).
 *
 * @param {string} deviceId
 * @param {string} kind
 * @returns {string}
 */
function deviceTopic(deviceId, kind) {
  const parts = split(deviceId);
  if (parts) return `homecore/devices/${parts[0]}/${parts[1]}/${kind}`;
  // TRANSITION(plugin-identity): flat topic for an id without an instance; remove with the flat topics.
  return `homecore/devices/${deviceId}/${kind}`;
}

/**
 * The flat copy of a command core also sends, during the transition, to a
 * device with an instance. Anything acting on a command acts on the branch
 * one only.
 *
 * TRANSITION(plugin-identity): goes when core stops doubling commands.
 *
 * @param {{deviceId: string, branch: boolean}} parsed - From {@link parseDeviceTopic}.
 * @returns {boolean}
 */
function isTransitionCopy(parsed) {
  return !parsed.branch && split(parsed.deviceId) !== null;
}

/**
 * Read a device topic of either shape: `{deviceId, kind, branch}`, where
 * `deviceId` is `hue.x` from a branch topic and the id as written from a flat
 * one, `kind` is one of {@link DEVICE_TOPICS}, and `branch` says whether it
 * came in the instance's branch. Null for anything else, including filters
 * (`+`, `#`) and a branch whose instance or local id is not valid.
 *
 * @param {string} topic
 * @returns {{deviceId: string, kind: string, branch: boolean}|null}
 */
function parseDeviceTopic(topic) {
  const prefix = 'homecore/devices/';
  if (typeof topic !== 'string' || !topic.startsWith(prefix)) return null;
  const rest = topic.slice(prefix.length);
  if (rest.includes('+') || rest.includes('#')) return null;
  let middle = null;
  let kind = null;
  for (const k of DEVICE_TOPICS) {
    if (rest.endsWith(`/${k}`)) {
      middle = rest.slice(0, rest.length - k.length - 1);
      kind = k;
      break;
    }
  }
  if (kind === null) return null;
  const slash = middle.indexOf('/');
  if (slash < 0) {
    if (middle === '') return null;
    // TRANSITION(plugin-identity): flat shape; remove with the flat topics (and `branch`).
    return { deviceId: middle, kind, branch: false };
  }
  const instance = middle.slice(0, slash);
  const local = middle.slice(slash + 1);
  if (!validInstance(instance) || !validLocalId(local)) return null;
  return { deviceId: `${instance}.${local}`, kind, branch: true };
}

/**
 * A local id built from parts (hub, kind, upstream id…), each made safe:
 * lower-cased, anything outside `a-z 0-9 _ -` turned into `_`, runs of `_`
 * collapsed and the ends trimmed; empty parts are skipped and the rest joined
 * with `_`. Null when nothing is left or the result is longer than 64: an id
 * is never silently cut, which could make two devices one.
 *
 * Build it from the device's permanent upstream identity (serial, MAC,
 * hub-assigned number), never a display name; add the hub when one plugin can
 * serve more than one.
 *
 * @param {string[]} parts
 * @returns {string|null}
 */
function localId(parts) {
  let out = '';
  for (const part of parts) {
    let clean = '';
    // Per character, as core does (no context-dependent lower-casing).
    for (const ch of String(part)) {
      for (const lower of ch.toLowerCase()) {
        const c = /^[a-z0-9-]$/.test(lower) ? lower : '_';
        if (!(c === '_' && clean.endsWith('_'))) clean += c;
      }
    }
    clean = clean.replace(/^[_-]+|[_-]+$/g, '');
    if (clean === '') continue;
    if (out !== '') out += '_';
    out += clean;
  }
  return validLocalId(out) ? out : null;
}

/**
 * The device id for a local id of this plugin's: `plugin.hue` and `abc` →
 * `hue.abc`. Null when the instance or local id isn't valid.
 *
 * @param {string} pluginId
 * @param {string} local
 * @returns {string|null}
 */
function deviceIdFor(pluginId, local) {
  const instance = instanceOf(pluginId);
  return validInstance(instance) && validLocalId(local) ? `${instance}.${local}` : null;
}

module.exports = {
  INSTANCE_MAX,
  LOCAL_ID_MAX,
  DEVICE_TOPICS,
  instanceOf,
  validInstance,
  validLocalId,
  split,
  deviceTopic,
  isTransitionCopy,
  parseDeviceTopic,
  localId,
  deviceIdFor,
};
