'use strict';

// The lock a plugin and homeCore share on the plugin's config file, and the
// write that goes with it.
//
// homeCore and a plugin each read the config, changed it and wrote it whole;
// at the same moment, one change was lost. The other SDKs took an advisory
// flock for it, which Node.js does not have, so the lock is a file every
// language can make (homeCore's docs/plugin-development.md, §6). The name
// and the line pinned here are pinned the same way in homeCore and in the
// other SDKs.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const sdk = require('../index');
const configFile = require('../lib/configFile');

const {
  lock, lockSync, withLock, lockPath, write, WAIT_MS, STALE_MS,
} = configFile;

let dir;
let warned;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hc-sdk-config-file-'));
  warned = [];
  jest.spyOn(console, 'warn').mockImplementation((m) => { warned.push(String(m)); });
});

afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

const names = () => fs.readdirSync(dir).sort();
const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

/** Take the lock by the spec's steps, with none of the module's code. */
function takeByHand(config, line) {
  const fd = fs.openSync(lockPath(config), 'wx', 0o600);
  fs.writeSync(fd, line);
  fs.closeSync(fd);
}

/** Make the lock file look last changed that long ago (ahead when negative). */
function dateLock(config, msAgo) {
  const when = new Date(Date.now() - msAgo);
  fs.utimesSync(lockPath(config), when, when);
}

test('the module is exported', () => {
  expect(sdk.configFile).toBe(configFile);
});

test('the lock file is the one homeCore uses', () => {
  expect(lockPath('/srv/hc/config/plugins/thermostat.toml'))
    .toBe('/srv/hc/config/plugins/.thermostat.toml.lock');
  expect(lockPath('config.toml')).toBe('.config.toml.lock');
});

test('the lock is a file with the holder\'s line, deleted on release', async () => {
  const file = path.join(dir, 'config.toml');
  const held = await lock(file);
  expect(held.held).toBe(true);
  const line = fs.readFileSync(lockPath(file), 'utf8');
  expect(line).toMatch(new RegExp(`^pid=${process.pid} at_ms=\\d{13} id=[0-9a-f]{16}\\n$`));
  if (process.platform !== 'win32') {
    expect(fs.statSync(lockPath(file)).mode & 0o777).toBe(0o600);
  }
  held.release();
  expect(names()).toEqual([]);
  held.release(); // a second release is nothing
  expect(warned).toEqual([]);
});

test('an edit waits for the one homeCore is making', async () => {
  const file = path.join(dir, 'config.toml');
  fs.writeFileSync(file, 'level = "info"\nsetpoint = 20\n');
  takeByHand(file, 'pid=1 at_ms=1 id=00000000000000aa\n');
  const coreRead = fs.readFileSync(file, 'utf8');

  let done = false;
  const plugin = withLock(file, (held) => {
    expect(held.held).toBe(true);
    write(file, fs.readFileSync(file, 'utf8').replace('setpoint = 20', 'setpoint = 22'));
    done = true;
  });
  await sleep(200);
  expect(done).toBe(false);
  fs.writeFileSync(file, coreRead.replace('info', 'debug'));
  fs.unlinkSync(lockPath(file));
  await plugin;

  const text = fs.readFileSync(file, 'utf8');
  expect(text).toContain('level = "debug"');
  expect(text).toContain('setpoint = 22');
});

// Few of them: each write is synced to disk, and on a busy disk a long queue
// of them outlasts the two-second wait.
test('edits made at once all land', async () => {
  const file = path.join(dir, 'config.toml');
  fs.writeFileSync(file, '');
  await Promise.all(Array.from({ length: 6 }, (_, n) => withLock(file, async (held) => {
    expect(held.held).toBe(true);
    const text = fs.readFileSync(file, 'utf8');
    // The others get to run here, between the read and the write.
    await sleep(2);
    write(file, `${text}k${n} = true\n`);
  })));
  const text = fs.readFileSync(file, 'utf8');
  for (let n = 0; n < 6; n += 1) expect(text).toContain(`k${n} = true\n`);
  expect(names()).toEqual(['config.toml']);
});

test('withLock releases when the edit throws', async () => {
  const file = path.join(dir, 'config.toml');
  await expect(withLock(file, () => { throw new Error('no'); })).rejects.toThrow('no');
  expect(names()).toEqual([]);
});

test.each([
  ['lock', (file) => lock(file)],
  ['lockSync', async (file) => lockSync(file)],
])('a lock held too long is given up on (%s)', async (_name, take) => {
  const file = path.join(dir, 'config.toml');
  const stuck = lockSync(file);
  const line = fs.readFileSync(lockPath(file), 'utf8');
  const started = Date.now();
  const second = await take(file);
  const waited = Date.now() - started;
  expect(second.held).toBe(false);
  expect(waited).toBeGreaterThanOrEqual(WAIT_MS - 50);
  expect(waited).toBeLessThan(WAIT_MS + 2000);
  expect(warned.join('\n')).toContain('without the lock');
  second.release();
  expect(fs.readFileSync(lockPath(file), 'utf8')).toBe(line);
  stuck.release();
  expect(fs.existsSync(lockPath(file))).toBe(false);
});

test('a lock left by a dead holder is taken over', async () => {
  const file = path.join(dir, 'config.toml');
  takeByHand(file, 'pid=999999 at_ms=1 id=00000000000000bb\n');
  dateLock(file, STALE_MS + 1000);
  const started = Date.now();
  const held = lockSync(file);
  expect(held.held).toBe(true);
  expect(Date.now() - started).toBeLessThan(1000);
  expect(warned.join('\n')).toContain('pid=999999');
  expect(names()).toEqual(['.config.toml.lock']);
  held.release();
  expect(names()).toEqual([]);
});

test('a lock dated far ahead is stale and a recent one is not', async () => {
  const file = path.join(dir, 'config.toml');
  takeByHand(file, 'pid=999999 at_ms=1 id=00000000000000cc\n');
  dateLock(file, -60000);
  const held = await lock(file);
  expect(held.held).toBe(true);
  held.release();

  takeByHand(file, 'pid=999999 at_ms=1 id=00000000000000dd\n');
  dateLock(file, 5000);
  expect((await lock(file)).held).toBe(false);
  dateLock(file, -5000);
  expect((await lock(file)).held).toBe(false);
}, 15000);

test('waiters at a dead lock take it one at a time', async () => {
  const file = path.join(dir, 'config.toml');
  fs.writeFileSync(file, '');
  takeByHand(file, 'pid=999999 at_ms=1 id=00000000000000ee\n');
  dateLock(file, 60000);
  await Promise.all(Array.from({ length: 6 }, (_, n) => withLock(file, async (held) => {
    expect(held.held).toBe(true);
    const text = fs.readFileSync(file, 'utf8');
    await sleep(2);
    write(file, `${text}k${n} = true\n`);
  })));
  const text = fs.readFileSync(file, 'utf8');
  for (let n = 0; n < 6; n += 1) expect(text).toContain(`k${n} = true\n`);
  expect(names()).toEqual(['config.toml']);
});

// Of several waiters that all saw a dead lock, the second used to take away
// the lock the first had just made in its place. Only the waiter that could
// create the takeover file may delete a dead lock: while another's is there
// the dead lock stands, and one left by a waiter that died itself is cleared
// away with it.
test('a dead lock is taken over by whoever has the takeover file', async () => {
  const file = path.join(dir, 'config.toml');
  const takeover = path.join(dir, '.config.toml.lock.takeover');
  takeByHand(file, 'pid=999999 at_ms=1 id=00000000000000ff\n');
  dateLock(file, STALE_MS + 1000);
  fs.writeFileSync(takeover, 'pid=999998 at_ms=1 id=00000000000000fe\n');
  expect((await lock(file)).held).toBe(false);
  expect(fs.readFileSync(lockPath(file), 'utf8')).toBe('pid=999999 at_ms=1 id=00000000000000ff\n');

  dateLock(file, STALE_MS + 1000);
  const longAgo = new Date(Date.now() - STALE_MS - 1000);
  fs.utimesSync(takeover, longAgo, longAgo);
  const started = Date.now();
  const held = await lock(file);
  expect(held.held).toBe(true);
  expect(Date.now() - started).toBeLessThan(1000);
  expect(fs.existsSync(takeover)).toBe(false);
  held.release();
  expect(names()).toEqual([]);
});

test('a holder that lost its lock leaves the new holder\'s alone', () => {
  const file = path.join(dir, 'config.toml');
  const slow = lockSync(file);
  dateLock(file, STALE_MS + 1000);
  const next = lockSync(file);
  expect(next.held).toBe(true);
  const line = fs.readFileSync(lockPath(file), 'utf8');
  expect(slow.refresh()).toBe(false);
  slow.release();
  expect(fs.readFileSync(lockPath(file), 'utf8')).toBe(line);
  expect(warned.join('\n')).toContain('another writer\'s now');
  next.release();
  expect(fs.existsSync(lockPath(file))).toBe(false);
});

test('a refreshed lock is not taken over', () => {
  const file = path.join(dir, 'config.toml');
  const slow = lockSync(file);
  dateLock(file, STALE_MS + 1000);
  expect(slow.refresh()).toBe(true);
  expect(Math.abs(Date.now() - fs.statSync(lockPath(file)).mtimeMs)).toBeLessThan(5000);
  slow.release();
});

test('a lock that can\'t be made is given up on at once', () => {
  const file = path.join(dir, 'no-such-folder', 'config.toml');
  const started = Date.now();
  expect(lockSync(file).held).toBe(false);
  expect(Date.now() - started).toBeLessThan(500);
  expect(warned.join('\n')).toContain('Could not create the lock file');
});

(process.platform === 'win32' ? test.skip : test)(
  'a write keeps the file\'s permissions and a new file is private',
  () => {
    const fresh = path.join(dir, 'new.toml');
    write(fresh, 'a = 1\n');
    expect(fs.statSync(fresh).mode & 0o777).toBe(0o600);
    const kept = path.join(dir, 'kept.toml');
    fs.writeFileSync(kept, 'x');
    fs.chmodSync(kept, 0o640);
    write(kept, Buffer.from('y'));
    expect(fs.statSync(kept).mode & 0o777).toBe(0o640);
    expect(fs.readFileSync(kept, 'utf8')).toBe('y');
    expect(names()).toEqual(['kept.toml', 'new.toml']);
  },
);

test('a write that fails leaves the old file and nothing beside it', () => {
  const file = path.join(dir, 'config.toml');
  fs.writeFileSync(file, 'old');
  expect(() => write(file, 5)).toThrow(TypeError);
  expect(() => write(path.join(dir, 'is-a-folder', 'config.toml'), 'x')).toThrow();
  fs.mkdirSync(path.join(dir, 'taken'));
  expect(() => write(path.join(dir, 'taken'), 'x')).toThrow();
  expect(fs.readFileSync(file, 'utf8')).toBe('old');
  expect(names()).toEqual(['config.toml', 'taken']);
});

// The SDK's own save of the config (homeCore's raw editor) wrote straight
// over the file, with nothing to keep it apart from homeCore's edit of the
// same file: a reader could see half of it, and one of two changes could be
// lost. It takes the lock both sides use (and lets it go), and the file is a
// new one moved into place.
test('set_config moves the file into place under the lock', () => {
  const file = path.join(dir, 'config.toml');
  fs.writeFileSync(file, '[demo]\nvalue = 42\n');
  const before = fs.statSync(file).ino;
  const taken = jest.spyOn(configFile, 'lockSync');
  const plugin = new sdk.PluginBase({ pluginId: 'plugin.test' });
  plugin._configPath = file;
  const replies = [];
  plugin._respond = (id, reply) => { replies.push([id, reply]); };
  plugin._handleSetConfig({ config: '[demo]\nvalue = 99\n' }, 'r1');
  expect(replies).toEqual([['r1', undefined]]);
  expect(taken).toHaveBeenCalledWith(file);
  expect(fs.readFileSync(file, 'utf8')).toBe('[demo]\nvalue = 99\n');
  expect(fs.statSync(file).ino).not.toBe(before);
  expect(names()).toEqual(['config.toml']);
});

// The lock taken by the spec's steps alone, in Python, with nothing but its
// standard library: holds it, says so, then counts up in the file under it.
const PYTHON_PEER = `
import os, sys, time
cfg, n = sys.argv[1], int(sys.argv[2])
d, b = os.path.split(cfg)
lock = os.path.join(d, "." + b + ".lock")
def take():
    while True:
        try:
            fd = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
            break
        except FileExistsError:
            time.sleep(0.01)
    os.write(fd, b"pid=%d at_ms=%d id=%016x\\n" % (os.getpid(), int(time.time() * 1000), 7))
    os.close(fd)
take()
print("held", flush=True)
time.sleep(0.4)
os.unlink(lock)
for _ in range(n):
    take()
    with open(cfg) as f:
        v = int(f.read().strip() or 0)
    with open(cfg + ".peer", "w") as f:
        f.write(str(v + 1))
    os.replace(cfg + ".peer", cfg)
    os.unlink(lock)
    time.sleep(0.003)
`;

const python = ['python3', 'python'].find(
  (exe) => spawnSync(exe, ['-c', 'pass']).status === 0,
);

// The lock has to hold between processes and between languages: this side
// waits while a Python process holds it, and then both count up in one
// file, each under the lock; no count is lost.
(python ? test : test.skip)('another process in another language shares the lock', async () => {
  const file = path.join(dir, 'count.toml');
  fs.writeFileSync(file, '0');
  const peer = spawn(python, ['-c', PYTHON_PEER, file, '40'], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const exited = new Promise((resolve) => { peer.on('exit', resolve); });
  try {
    const said = await new Promise((resolve) => { peer.stdout.once('data', (d) => resolve(String(d))); });
    expect(said.trim()).toBe('held');
    const started = Date.now();
    const first = await lock(file);
    expect(first.held).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(150);
    first.release();
    for (let i = 0; i < 40; i += 1) {
      const held = i % 2 ? lockSync(file) : await lock(file);
      expect(held.held).toBe(true);
      write(file, String(Number(fs.readFileSync(file, 'utf8').trim()) + 1));
      held.release();
      await sleep(3);
    }
    expect(await exited).toBe(0);
  } finally {
    if (peer.exitCode === null) peer.kill();
  }
  expect(fs.readFileSync(file, 'utf8').trim()).toBe('80');
  expect(warned).toEqual([]);
}, 30000);
