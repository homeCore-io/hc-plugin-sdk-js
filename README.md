# hc-plugin-sdk-js

[![CI](https://github.com/homeCore-io/hc-plugin-sdk-js/actions/workflows/ci.yml/badge.svg)](https://github.com/homeCore-io/hc-plugin-sdk-js/actions/workflows/ci.yml)

Write a [homeCore](https://github.com/homeCore-io/homeCore) plugin in Node.js.

Extend `PluginBase`, say what your devices are, handle commands. The SDK covers
the MQTT connection, registration, the management protocol, notices, alerts,
capability actions, files sent to an action and the plugin's own screens.

A Node.js plugin runs in a homeCore
[plugin runtime](https://homecore.io/docs/plugins/runtimes).
[hc-zigbee](https://github.com/homeCore-io/hc-zigbee) and
[hc-matter](https://github.com/homeCore-io/hc-matter) are full examples. The
guide for plugin authors is at
https://homecore.io/docs/plugins/developing-plugins

## Your first plugin

homeCore starts a plugin with one argument, the path of its config file, and
writes a `[homecore]` table into that file with everything needed to log in to
its broker:

```toml
[homecore]
broker_host = "127.0.0.1"
broker_port = 1883
plugin_id   = "plugin.mylight"
password    = "..."
```

This SDK has no config loader, so the plugin reads the file itself. Any TOML
parser works; this uses [smol-toml](https://www.npmjs.com/package/smol-toml)
(`npm install smol-toml`):

```javascript
#!/usr/bin/env node
'use strict';

const fs = require('fs');
const { parse } = require('smol-toml');
const { PluginBase } = require('homecore-plugin-sdk');

// homeCore starts a plugin as `<binary> <config path>`.
const configPath = process.argv[2];
if (!configPath) {
  console.error('usage: mylight <config.toml>');
  process.exit(2);
}
const config = parse(fs.readFileSync(configPath, 'utf8'));
const hc = config.homecore || {};

class MyLight extends PluginBase {
  onConnect() {
    // Register here, not in the constructor: this runs again after a reconnect.
    this.enableManagement({ version: '1.0.0', configPath });
    const lamp = this.deviceId('desk_lamp'); // 'mylight.desk_lamp' for plugin.mylight
    this.registerDeviceFull(lamp, 'Desk Lamp', { deviceType: 'light' });
    this.publishAvailability(lamp, true);
    this.publishState(lamp, { on: false, brightness_pct: 0 });
  }

  onCommand(deviceId, payload) {
    // Do whatever the real device needs, then publish what actually happened:
    // homeCore never writes device state itself.
    const state = { on: !!payload.on };
    this.publishStateForCommand(deviceId, state, payload, 'mylight');
  }
}

new MyLight({
  pluginId:   hc.plugin_id,
  brokerHost: hc.broker_host,
  brokerPort: hc.broker_port,
  password:   hc.password,
}).run();
```

Take the plugin id from `plugin_id`: homeCore minted the password for that id,
and the broker refuses any other. Keep your own settings in other tables of the
same file (`config.mylight`, say), and pass `configPath` to `enableManagement`
so homeCore's config editor edits that same file.

`run()` returns the mqtt.js client and keeps running. Options left out fall
back to the `HC_BROKER_HOST` / `HC_BROKER_PORT` / `HC_PLUGIN_PASSWORD`
environment variables, which are for running a plugin by hand without a config
file.

## Installing

Requires Node.js 22 or later. In a homeCore Node.js plugin runtime, a plugin runs on the Node it was built for (24 or 26 today).

### Working inside the homeCore workspace

If you cloned the whole workspace (`core/`, `plugins/`, `sdks/` side by
side, with `hc-scripts/workspace-clone.sh`), install from the checkout. Your
plugin then picks up SDK edits with no commit, tag or reinstall in between,
which is what you want while developing the two together.

```bash
# from your plugin's directory, e.g. plugins/hc-mything/
npm install ../../sdks/hc-plugin-sdk-js
```

npm records this as `file:../../sdks/hc-plugin-sdk-js`. It is relative, so the
`package.json` stays valid for anyone else with the same workspace layout, and
npm links the directory rather than copying it, so SDK edits are live
immediately.

### From a release

Nothing is published to npm yet. Install from the GitHub tag, which pins you
to a known release the same way the Rust SDK's git dependency does:

```bash
npm install github:homeCore-io/hc-plugin-sdk-js#v0.4.20
```

## How a plugin fits into homeCore

Everything travels over MQTT. Your plugin owns its devices' state; homeCore owns
the rules and the UI.

```
your device  ←→  your plugin  ──state──▶  homeCore  ──▶  rules, UI, history
                              ◀──cmd────
```

Four consequences worth internalising:

1. **Publish what happened, not what was asked.** A command is a request. If the
   bulb refuses, publish the state it is actually in. That is why the UI can
   show a light as off after a failed command instead of lying.
2. **Register in `onConnect`.** It fires on every connect, so a reconnect
   re-registers and re-subscribes.
3. **You only see your own devices.** Registering a device subscribes to that
   device's command topic and nothing else.
4. **Use homeCore's names and units.** A shared idea has one name, one unit:
   `on`, `brightness_pct` (0–100), `color_temp` (kelvin), `transition_ms`,
   `open` (`true` = open), `occupied`, `battery_pct`, `humidity`,
   `illuminance` (lux), temperatures in **°C**, and the rest of the table in
   `core/crates/hc-types/src/device_vocabulary.rs`. Convert from the device's
   own scale inside the plugin, both ways; showing °F is the app's job. A
   command arrives as one of two shapes — an attribute write, `{"on": true}`,
   or a declared action, `{"action": "toggle"}` — never `{"command": …}`.
   `{"on": true}` restores the last level. See "Names and units" in
   `core/docs/plugin-development.md`.

## Device ids

A device id is `<instance>.<local id>`: the instance is your plugin as homeCore
named it at install (`plugin.hue` → `hue`), the local id is yours, unique
within the plugin. `this.deviceId(local)` builds it and throws on a local id
outside `a-z 0-9 _ -` (starting with a letter or digit, at most 64). Build the
local id from the device's permanent upstream identity — serial, MAC,
hub-assigned number, never a display name — with `localId([...parts])`, which
makes each part safe and returns `null` rather than cutting an id short:

```javascript
const { localId } = require('homecore-plugin-sdk');
const id = this.deviceId(localId([hub.serial, 'light', light.uniqueId]));
```

A device's topics follow its id: `hue.abc` is in its plugin's branch,
`homecore/devices/hue/abc/state`, `…/cmd` and the rest. The SDK builds every
topic for you (`deviceTopic(id, kind)` and `parseDeviceTopic(topic)` are
exported for anything else). An id that is not `<instance>.<local id>` has no
topics: every `registerDevice*`, `subscribeCommands` and `subscribeState`
throws for one, before anything is sent.

## Installing it into homeCore

homeCore owns your plugin's config at `config/plugins/<plugin_id>.toml` and
starts the plugin as `<binary> <config path>`, so the path arrives as
`process.argv[2]`.

Because the config path is the only argument, `binary` has to be something
that runs your plugin by itself. `/usr/bin/node` won't work: it would try to
run the config file as JavaScript. Give the plugin's entry file a
`#!/usr/bin/env node` first line (as above), mark it executable with
`chmod +x`, and point `binary` at it. Declare the plugin in homeCore's
`homecore.toml` so it gets supervised:

```toml
[[plugins]]
id      = "plugin.mylight"
binary  = "/opt/hc-mylight/mylight.js"
config  = "config/plugins/plugin.mylight.toml"
enabled = true
```

## Management: heartbeat, config, actions

Call `enableManagement()` from `onConnect` and homeCore can supervise the plugin
— heartbeat it, restart it, read and write its config, change its log level.
Without it the plugin runs but shows as offline.

```javascript
onConnect() {
  this.enableManagement({
    intervalSecs: 60,          // core marks a plugin offline after 90s
    version: '1.2.0',
    configPath: process.argv[2],
  });
}
```

Calling it again, as `onConnect` does after a reconnect, replaces the heartbeat
timer, so the plugin keeps exactly one.

An operator can change the plugin's log level from homeCore
(`set_log_level`). The SDK applies it to log forwarding in place of
`enableLogForwarding`'s `minLevel`, and calls `onLogLevel(level)` so you can
apply it to your own logger. `this.logLevel` holds the last level set.

## Notices — telling the operator what is wrong

A status of *active* answers "is the process alive". It cannot say "alive, but
unable to do its job", and that is the state operators actually get stuck in.

A notice puts your diagnosis on the plugin's card in the UI:

```javascript
const { PluginNotice } = require('homecore-plugin-sdk');

if (!this.bridgeReachable()) {
  this.notices.raise(PluginNotice.error(
    'bridge_unreachable',
    'The bridge stopped answering, so no device state is updating.',
    { remedy: 'Check that the bridge is powered on and on this network.' },
  ));
} else {
  this.notices.clear('bridge_unreachable');
}
```

**A notice is state, not a log line.** The full set rides on every heartbeat and
homeCore replaces what it held, so a cleared notice disappears on its own —
nothing to acknowledge, nothing to expire.

The heartbeat also carries how many devices the plugin has registered. When
that set changes, a heartbeat goes out 2 s after the last device was registered
or removed, and no later than 5 s after the first of a burst, so homeCore's
count does not wait for the next regular heartbeat. Registering a device the
plugin already has sends nothing extra.

A plugin that is asked to stop sends one last heartbeat with
`"stopping": true` first, before it marks its devices and itself offline, and
no heartbeat after it. homeCore then forgets that copy at once: if another
copy of the plugin is still running, the plugin and its devices stay as they
are and the "copies are running at once" problem ends right away. A plugin that is killed sends neither; the broker
says `offline` for it.

The trap is raising once at startup and never looking again. A plugin that
reports `no_devices_configured` at boot is still showing it after the operator
has added devices. Re-derive conditions where you already loop: after a poll,
after a reconnect, after a config change. `notices.set([...])` replaces the whole
set at once, which is the safest shape when a sync cycle recomputes everything.

Levels are `PluginNotice.info`, `.warning`, and `.error`.

## Connection health, diagnostics and command results

Every heartbeat says who sent it, so homeCore can tell two copies of a plugin
apart without a shell on the host:

| Field | Meaning |
|---|---|
| `instance_id` | Random, chosen once per process start |
| `pid` | The process id |
| `connects` | Broker connections accepted since start (1 = never reconnected) |
| `replaced` | Connections that ended within 5 s of being accepted — most likely another client with this id took its place |
| `dropped_commands` | Commands the plugin received but could not handle |
| `diagnostics` | Whatever your plugin puts there (below); left out when empty |

**One connection per id.** `run()` throws `DuplicatePluginError` if this
process already has a connection with the same plugin id to the same broker
(host and port), including when `run()` is called twice on one plugin. Two
clients with one id push each other off the broker every few seconds, and
commands reaching the wrong one are lost. Plugins on different brokers (tests
that each start their own) can share an id. The id is free again once
`stop()` has resolved, which it does even when the broker is unreachable. A
plugin runs once: `run()` after `stop()` throws; create a new instance.

**Notices the SDK raises itself.** More than 3 replaced connections within 5
minutes raises the error notice `connection_replaced` ("another connection
keeps taking this plugin's place"); it clears after 5 minutes without one. A
login the broker refuses raises the error notice `login_refused`, and the SDK
keeps retrying, 2 s after the first refusal and doubling up to a minute
apart; a successful connect clears it and resets the pace. A disconnect the
plugin asked for (`stop()`) never counts as replaced. A subscription the
broker refuses (one homeCore's Mosquitto permissions don't allow) is logged
and raises the error notice `subscription_refused`, naming the topics: nothing
on them reaches the plugin. Every subscription on the connection is checked,
the SDK's own, mqtt.js's after a reconnect, and any you make on the client
`run()` returns. A topic accepted later leaves the notice, and it clears when
none is left. Each new connection asks for every subscription again, and the
notice stands until the broker's answers say otherwise.

**Diagnostics** are free-form facts for someone troubleshooting from a
distance. homeCore passes them through unchanged and shows them on the
plugin's page. They go out with the next heartbeat:

```js
this.setDiagnostic('last_good_poll', new Date().toISOString());
this.setDiagnostic('event_stream', 'connected');
this.setDiagnostic('event_stream', null);          // removes the key
this.setDiagnostics({ bridges_reachable: 2 });     // replaces the whole object
```

**Dropped commands.** Call `this.droppedCommand()` wherever you throw a
command away (a full queue, a device that isn't ready). The SDK counts one
itself when `onCommand` throws or its promise rejects; it logs the error and
keeps running.

**Command results.** Once you have acted on a command, you can say how it
went: `ok: false` marks the command failed and shows your message to the
operator, `ok: true` confirms it even when no state changed. Pass the command
you are answering (`command: payload`, or `commandId:` if you read it with
`commandId(payload)` before queuing the work) and homeCore settles exactly
that command. Without it, homeCore settles the oldest command to the device
it still waits on, which a late answer can get wrong. A result is optional; a
state update after the command confirms it too.

```js
async onCommand(deviceId, payload) {
  try {
    await this.hub.send(deviceId, payload);
  } catch {
    this.publishCommandResult(deviceId, false, {
      code: 'unreachable', message: 'The hub did not answer.', command: payload,
    });
    return;
  }
  this.publishCommandResult(deviceId, true, { command: payload });
}
```

It goes to the device's `cmd/result` topic as
`{"ok": bool, "code"?: string, "message"?: string, "command_id"?: string}`,
QoS 1, not retained.

**homeCore's own keys.** Every command carries two keys homeCore adds for its
own bookkeeping: `_hc` (who sent it, and the command's id) and
`correlation_id`. They are not device settings. `commandFields(payload)`
gives the command without them (the list is `COMMAND_METADATA_KEYS`). Use it
before passing a command on to a device, or before reporting keys the device
does not take; otherwise the plugin complains about every command.

## Alerts — what needs attention about a device

Notices are about the plugin; **alerts** are about its devices, and live in
the house's alert list (homeCore 0.1.85). Declare the kinds you can raise on
the manifest, then say which are true of a device now — the whole list each
time; an empty one clears them:

```js
const {
  AlertAction, AlertSeverity, Capabilities, PluginAlert, PluginAlertKind,
} = require('homecore-plugin-sdk');

this.enableManagement({
  capabilities: new Capabilities([], {
    alertKinds: [
      new PluginAlertKind('firmware_update', 'Firmware update available', {
        severity: AlertSeverity.INFO,
        defaultOn: false, // news, not a problem: off until someone turns it on
      }),
    ],
  }),
});

this.setAlerts('wled_1', [
  new PluginAlert('firmware_update', 'Firmware 17.0.0 is out', {
    key: '17.0.0', // "skip this one" skips this version, not the kind
    action: new AlertAction('Update…', 'install_firmware', { // a device action
      params: { version: '17.0.0' },
      confirm: true,
    }),
  }),
]);

// ...and once it is installed:
this.setAlerts('wled_1', []);
```

**An alert is current state, not an event.** homeCore replaces what it held
with each list, so one you stop sending has cleared. Set it when something
changes, not on a timer.

homeCore decides whether each is shown and where it is sent, never shows a
plugin's alert as critical (a plugin asking for `critical` gets `error`), and
lets automations start on, check and act on them. A kind's `defaultOn`
defaults to `true`; set it `false` for news that isn't a problem, so it stays
off until someone turns it on. `AlertAction` runs one of the device's actions
by default; `{ target: AlertActionTarget.PLUGIN }` runs one of the plugin's
own. `setPluginAlerts([...])` does the same for alerts about the plugin itself
— a login that expired, a bridge that needs its button pressed. Alerts are
retained and said again on every reconnect.

## Capability actions — buttons in the UI

Declare an action and it appears as a button on your plugin's page, and becomes
callable from hc-mcp. Neither needs code written for your plugin specifically.

```javascript
const { Action, Capabilities } = require('homecore-plugin-sdk');

onConnect() {
  this.enableManagement({
    configPath: process.argv[2],
    capabilities: new Capabilities([
      new Action({
        id: 'rescan',
        label: 'Rescan devices',
        description: 'Ask the bridge for its current device list.',
      }),
    ]),
  });
}

async onAction(action, params, ctx) {
  if (action === 'rescan') {
    const found = await this.rescan();
    return { found: found.length };   // an object is the result
  }
  return null;                        // null means "not mine"
}
```

Handlers may be async — the SDK awaits them. Throwing is how a handler reports
a failure: one that throws, or whose promise rejects, is logged with its stack
and answered with `{status: "error", error: "action failed: <message>"}`, so
homeCore is not left waiting. An `onSetConfig` that throws, or a result that
cannot be sent as JSON, is answered with
`"the plugin failed while handling <action>: <message>"`. A streaming action
that throws ends its stream with an `error` event.

### Actions that take a while

Set `stream: true` and your handler receives a `StreamContext` to report through
as it works. That is what drives a live progress bar and a list of devices
appearing one at a time, instead of a spinner that says nothing.

```javascript
new Action({
  id: 'discover', label: 'Discover devices', stream: true,
  cancelable: true, itemKey: 'serial', timeoutMs: 30000,
});
```

```javascript
async onAction(action, params, ctx) {
  if (action !== 'discover') return null;
  const hosts = this.candidates();
  for (const [i, host] of hosts.entries()) {
    if (ctx.isCanceled()) {        // cooperative — nothing interrupts you
      ctx.canceled();
      return;
    }
    ctx.progress({ percent: Math.floor((100 * i) / hosts.length), message: `Probing ${host}` });
    const dev = await probe(host);
    if (dev) ctx.itemAdd({ serial: dev.serial, name: dev.name });
  }
  ctx.complete({ found: hosts.length });
}
```

| Stage | Meaning |
|---|---|
| `ctx.progress({...})` | percent / label / message / data, as often as useful |
| `ctx.itemAdd/itemUpdate/itemRemove(data)` | one thing found or changed — include the `itemKey` field so the UI updates a row rather than appending |
| `ctx.warning(msg)` | recoverable; **the stream continues** |
| `ctx.awaitingUser(prompt, responseSchema, data)` | ask for something, then `await ctx.awaitRespond()` |
| `ctx.complete(data)` | terminal, success |
| `ctx.error(msg)` | terminal, failure |
| `ctx.canceled()` | terminal, after you notice `isCanceled()` |

Terminal stages are latched — the first wins. If your handler returns or rejects
without emitting one, the SDK sends an `error`, so the UI is never left waiting
on a stream that quietly stopped.

### Asking the operator something

```javascript
ctx.awaitingUser('Press the pairing button on the device now.');
const answer = await ctx.awaitRespond(60000);
```

`progress` and `awaitingUser` also take `data`, an object a plugin's own screen
reads from the stream (text as it is written, a preview to confirm). The
generic UI ignores it.

```javascript
ctx.progress({ message: 'Writing', data: { text: soFar } });
ctx.awaitingUser('Apply this change?', null, { preview: diff });
```

Each event's `ts` is later than the one before it on the same stream, by at
least a microsecond, so a reader that skips an event whose `ts` it has already
seen never loses one.

### Who called

homeCore passes the verified caller with every action: `{ uid, username, role,
scopes, kind }` (`kind` is `user`, `api_key`, `local_admin` or `whitelist`).
It is never mixed into `params`. A streaming handler reads `ctx.caller`; any
handler also gets it as a fourth argument. Handlers written with three
parameters keep working.

```javascript
onAction(action, params, ctx, caller) {
  if (action === 'whoami') return { name: caller ? caller.username : null };
  return null;
}
```

Most actions still need an admin (`plugins:write`), whatever role they declare.
An action declared with `requiresRole: RequiresRole.SIGNED_IN` can be called by
anyone signed in, household members and read-only accounts included, so use
`caller.scopes` to stay within what that person may do.

### Files sent to an action

A screen can send a file to an action (`host.upload(action, file, params)`, or
`POST /plugins/{id}/upload/{action}`, up to 32 MiB). homeCore sends it in
pieces; the SDK keeps them in a temporary file and runs the action with
`file_path` in its params:

```javascript
async onAction(action, params) {
  if (action === 'restore') {
    const backup = fs.readFileSync(params.file_path);
    return { restored: await this.restoreFrom(backup) };
  }
  return null;
}
```

The file is removed once the action has replied, or, for a streaming action,
once its stream has ended: copy it first to keep it. Other params arrive as
strings. Needs homeCore 0.1.87 or later.

## REST access from homeCore

A plugin that needs homeCore's REST API asks for scopes in its manifest, and
homeCore mints it a key on every start. Nothing to paste, nothing stored in the
config file.

```javascript
new Capabilities([...], { apiScopes: ['devices:read', 'devices:command'] });
```

The key arrives with the `api_access` management action. The SDK keeps it in
`this.apiAccess` (`url`, `key`, `scopes`; the key never shows when the object
is logged or turned into JSON) and calls your hook:

```javascript
onApiAccess(url, key, scopes) {
  this.rest = new MyClient(url, key);   // url already ends in /api/v1
}

// or, anywhere async:
const access = await this.waitForApiAccess(30000);   // null on timeout
```

homeCore leaves out scopes no plugin may hold (`users:write`,
`api_keys:admin`), so check `scopes` rather than assuming you got everything.

## Cross-device plugins

To read devices you do **not** own — a thermostat consuming sensors from other
plugins — subscribe explicitly and handle `onState`:

```javascript
onConnect() {
  this.subscribeState('sensor.hallway_temp');
}

onState(deviceId, state, retained) {
  this.recompute(deviceId, state, retained);
}
```

`retained` is true when the state is the broker's stored copy, delivered
because the plugin (re)subscribed — at start or after a reconnect — and false
for a live report. A retained state can be hours old, so don't take its
arrival as a new reading. Callbacks written as `onState(deviceId, state)` keep
working.

This needs a broader broker ACL than a normal plugin:
`allow_sub = ["homecore/devices/+/+/state"]`. Without it the broker refuses the
subscription and the plugin shows the `subscription_refused` notice. The SDK
asks for each `subscribeState` device again on every connect.

## Remote config

With `configPath` set, homeCore can read and write your config file. The raw
TOML editor sends text, which the SDK writes verbatim.

If you declare a `configSchema`, the UI renders a form and sends a structured
object instead. The SDK will not guess at TOML serialisation, so override
`onSetConfig` to take it:

```javascript
onSetConfig(config) {
  fs.writeFileSync(this._configPath, toToml(config));
  return true;      // false → the SDK answers with an error
}
```

## Saving to your own config file

homeCore saves your config file too, when someone changes a setting. If your
plugin also saves there (a setpoint, a token), two writers that each read the
file, change it and write it whole lose one of the changes. Hold the lock both
sides use from your read to your write:

```js
const { configFile } = require('homecore-plugin-sdk');

await configFile.withLock(path, () => {
  const text = fs.readFileSync(path, 'utf8');
  configFile.write(path, change(text));
});
```

`withLock` releases when the function returns, throws or rejects.
`configFile.lock(path)` resolves to the lock itself (call `release()` in a
`finally`), and `configFile.lockSync(path)` is the same without yielding, for
code that is not async.

Each waits up to two seconds for the other side. It never fails: if the
lock can't be had (a stuck writer, a folder that can't be written) it logs a
warning and the edit goes ahead without it; `held` says which. `write` puts
the text in a file beside the config and moves it into place, so nobody reads
half a file; an existing file keeps its permissions and a new one is the
owner's only. Work that could hold the lock for seconds calls `refresh()` at
least every 5 s.

The lock is a file, `.<config file name>.lock` beside the config, that
homeCore and every SDK create and delete by the same rules: the homeCore
repository's `docs/plugin-development.md`, §6. The SDK's own save of the
config (the raw editor above) takes it too.

## Your own screens

A plugin can carry web components — a page for itself, a panel for its devices
— and serve them itself. Build them into a folder with one ES module and a
`manifest.json` saying where each goes, ship the folder in your package as
`ui/` (list it in `package.json` `files`), and:

```javascript
const { ui } = require('homecore-plugin-sdk');
const { version } = require('./package.json');

onConnect() {
  const dir = ui.findDir(__dirname);
  if (dir) this.withUiDir(dir, version);
  this.enableManagement({ version, capabilities });
}
```

`ui.findDir(__dirname)` looks, in order, at `HC_PLUGIN_UI_DIR`; `ui/` in the
folder you pass (how your package installs it); `ui/` beside the program being
run (`process.argv[1]`); and, run from a source checkout, `<project>/ui/dist`,
where `<project>` is the nearest folder at or above it with a `package.json`.
Apart from the environment variable, a folder counts only if it holds
`manifest.json`.

The SDK declares them on the manifest (`ui`, with a hash of the files as their
`build`) and answers homeCore's requests for the files; homeCore passes them to
the web app and keeps none. A plugin with screens and no actions still
publishes its manifest. A folder that isn't there, or declares nowhere the app
can put it, is said in the log and skipped — the app shows its generic screens.
Every slot goes on as declared, extra fields (`label`, `forms`, `settings`, …)
included: which slots exist is homeCore's to decide, so the SDK never keeps a
plugin from offering one newer than itself.
Each element is handed the app's `host` — the plugin's devices, commands,
actions, settings and the app's look; its types are `core/sdk/ui`
(`@homecore/plugin-ui`). `plugins/hc-ecowitt/ui` in core is a complete one.

The `build` is the same in every homeCore SDK for the same folder: the first 8
bytes of SHA-256 over every file, sorted by path, each fed as its path, a 0
byte and its contents.

## API reference

### Devices

| Method | Purpose |
|---|---|
| `deviceId(local)` | `<instance>.<local>` for one of this plugin's devices; throws on an unsafe local id |
| `registerDeviceFull(id, name, { deviceType, area, capabilities })` | Register. Everything optional but id and name |
| `registerDeviceTyped(id, name, deviceType, area)` | Register against a built-in type |
| `registerDevice(id, name, capabilities, area)` | Register with an explicit JSON Schema |
| `registerDeviceSchema(id, schema)` | Publish a schema separately |
| `unregisterDevice(id)` | Retire it and clear its retained topics |
| `publishAvailability(id, bool)` | online / offline |

Registering also subscribes to that device's commands. In the Rust SDK those are
two separate calls and forgetting the second is the classic first-plugin bug;
here it is one.

### State

| Method | Purpose |
|---|---|
| `publishState(id, state)` | Full state, retained |
| `publishStatePartial(id, patch)` | Only the keys given; a `null` stays a null |
| `removalPatch(names)` | A partial that removes names you no longer publish |
| `publishStateForCommand(id, state, cmd, fallbackSource)` | Full state, with provenance from the command |
| `publishStatePartialForCommand(...)` | The partial equivalent |

Use the `ForCommand` forms when responding to a command: they carry who caused
the change, so the UI and the audit log can say so.

### Plugin

| Method | Purpose |
|---|---|
| `enableManagement({ intervalSecs, version, configPath, capabilities })` | Heartbeat, remote management, action manifest |
| `withUiDir(dir, version)` | Carry and serve the plugin's own screens |
| `enableLogForwarding(minLevel)` | Send your logs to homeCore's live log stream |
| `logInfo/logWarn/logError/logDebug(msg, fields)` | Forward one line |
| `publishPluginStatus(status)` | active / degraded / offline |
| `publishEvent(type, payload)` | A structured event on the bus |
| `notices` | `.raise()`, `.clear()`, `.set()`, `.snapshot()` |
| `setAlerts(deviceId, alerts)` | The alerts true of a device now; `[]` clears |
| `setPluginAlerts(alerts)` | The same, about the plugin itself |
| `enableDevicePersistence(path)` | Remember registered devices across restarts |
| `reconcileDevices(live)` | Unregister everything not in the live set |
| `stop()` | `onStop()`, every device offline, the plugin offline, disconnect |
| `apiAccess` / `waitForApiAccess(timeoutMs)` | REST access homeCore granted, or `null` |
| `publishCommandResult(deviceId, ok, { code, message })` | How a command went, on `cmd/result` |
| `droppedCommand()` / `droppedCommands` | Count a command you could not handle / the total |
| `setDiagnostic(key, value)` / `setDiagnostics(obj)` | The heartbeat's `diagnostics`; `null` removes a key |
| `connects` / `replaced` | Accepted connections / ones another client took over |

### Hooks to override

| Hook | When |
|---|---|
| `onConnect()` | Connected. Register devices, enable management |
| `onCommand(deviceId, payload)` | A command for one of your devices |
| `onAction(action, params, ctx, caller)` | A capability action; `ctx` only when streaming, `caller` optional |
| `onState(deviceId, state, retained)` | A device you subscribed to changed; `retained` is the MQTT retain flag |
| `onSetConfig(config)` | A structured config write |
| `onApiAccess(url, key, scopes)` | homeCore sent REST access (every start) |
| `onLogLevel(level)` | An operator changed the log level (`trace` to `error`) |
| `onStop()` | Stopping. Leave what you control safe; 1 second, may return a promise |

**Stopping.** homeCore and a plugin runtime stop a plugin with SIGTERM, and
kill it 2 seconds later. Once `run()` is called, SIGTERM and Ctrl-C call
`stop()`: your `onStop()`, then every registered device offline, the plugin
offline, and a disconnect once those are sent. Then the process exits. Don't
add a SIGTERM handler of your own; put what has to happen in `onStop()`.

**A plugin that goes without stopping.** The plugin connects with a Last Will:
if it is killed, crashes or loses its network, the broker publishes the same
retained `offline` on `homecore/plugins/<plugin id>/status` that `stop()` does.

**A connection that fails.** What was published and not yet acknowledged, and
what is published while there is no connection, goes out on the next one,
oldest first, before anything newer. A retained topic (a device's state) sends
its latest message only. Up to 1024 messages are held; a message that three
connections in a row failed with is dropped as the likely cause. Each drop is
logged. Forwarded log lines are not held, and neither are heartbeats: none is
made while there is no connection, an unacknowledged one is not sent again,
and with management on a fresh one goes out as soon as the plugin is connected
again, whether or not `onConnect()` calls `enableManagement()` a second time.

**A message too large.** homeCore's broker accepts 256 KiB a message
(`MAX_PUBLISH_BYTES`) and hangs up on a larger one, so the SDK refuses to send
it and logs the topic and the size. A heartbeat too large goes out without its
notices, a management answer becomes an error for whoever asked, a stream
event throws in the action, and a forwarded log line is cut.

The publish methods do not throw for it. Each returns a boolean, at once (not
a promise): `true` when the message was handed to the MQTT client, to be sent
now or held for the next connection; `false` when it was not sent, because it
is too large or because `run()` has not been called. Both cases are logged.

| Method | Returns |
|---|---|
| `publishState`, `publishStatePartial`, `publishStateForCommand`, `publishStatePartialForCommand` | `true` / `false` as above |
| `publishAvailability`, `publishPluginStatus`, `publishEvent`, `publishCommandResult` | the same |
| `registerDevice`, `registerDeviceTyped`, `registerDeviceFull`, `registerDeviceSchema` | the same; the `registerDevice*` three still throw for an id that is not `<instance>.<local id>` |
| `setAlerts`, `setPluginAlerts` | the same |
| `unregisterDevice` | `true` only when all four of its messages were handed over |

```js
if (!this.publishState(id, state)) {
  // Too large (or not running): logged, and homeCore keeps the last state.
}
```

## Secrets in logs

`enableLogForwarding()` publishes to a topic anything can subscribe to. Do not
interpolate credentials into log messages — the text is forwarded verbatim.

## Device persistence

When a device disappears from your upstream — a bulb deleted from the bridge, a
Z-Wave node excluded, an entry removed from config — its homeCore record has to
go too. Otherwise it lingers forever, still shown in the UI and still accepting
commands nothing will execute.

Knowing what disappeared means knowing what existed *before*, and a plugin that
has just restarted knows nothing. So the SDK can mirror every
register/unregister to a small JSON file:

```javascript
onConnect() {
  // Once, before registering anything.
  this.enableDevicePersistence(path.join(configDir, '.published-device-ids.json'));
}
```

Then, after a sync where you know the full live set:

```javascript
const report = this.reconcileDevices(bridge.devices().map((d) => d.id));
// report.staleUnregistered — gone upstream, now gone from homeCore
// report.unknownInLive     — ids you passed but never registered
```

Devices registered in *earlier runs* are retired too, which is the point: a
fresh process that has registered nothing can still clean up what the previous
one left behind.

The plugin id is inserted into the filename
(`.published-device-ids.plugin.hue.json`), because real deployments keep every
plugin's config in one directory and every plugin derives this path the same
way — unscoped, they would share one file and retire each other's devices.

**Only reconcile after a sync you trust.** On a partial fetch this unregisters
live devices behind a temporarily unreachable upstream — which looks exactly
like the bug it exists to prevent, except the devices were fine. Track an
"everything succeeded" flag across your per-source loop and pass the live set
only when it holds.

Plugins whose upstream reports irregularly — battery sensors that go quiet for
hours — should enable persistence but skip auto-reconcile. An operator can clear
zombies with `DELETE /api/v1/plugins/{id}/devices`.

## Parity with the Rust SDK

Almost everything the Rust SDK does is here: registration, state, availability, the
management protocol, log forwarding, notices, alerts, capability actions including
streaming, cross-device state subscription, the plugin's own screens, and files
sent to an action (from 0.4.7). The Rust SDK's pictures a plugin keeps
(`with_files_dir`) and its asynchronous action handlers are not here yet.

The whole process of building a plugin, screens and cards included, is in
the homeCore repository's `docs/plugin-development.md` and on the docs site:
https://homecore.io/docs/plugins/developing-plugins

## Development

```bash
npm ci
npm test
```

`examples/virtual_light.js` is a complete plugin. `examples/discovery_plugin.js`
demonstrates notices and both kinds of capability action.

## License

Dual-licensed under **MIT** or **Apache-2.0**, at your option.
