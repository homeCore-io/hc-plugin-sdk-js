'use strict';

/**
 * Changing the plugin's own config file without undoing homeCore's change.
 *
 * homeCore writes a plugin's config file too: a save in the plugin's
 * settings, its log level, a broker password minted for it. A plugin that
 * saves something there itself read the file, changed it and wrote it whole,
 * and so did homeCore, with nothing between the two processes: when both did
 * it at once, whichever wrote last put back the other's old values, and one
 * change was lost without a word.
 *
 * Both sides hold a lock from reading the file to writing it back:
 *
 * @example
 * const { configFile } = require('homecore-plugin-sdk');
 *
 * await configFile.withLock(path, () => {
 *   const text = fs.readFileSync(path, 'utf8');
 *   configFile.write(path, text.replace('old', 'new'));
 * });
 *
 * // or, where waiting up to two seconds without yielding is fine:
 * const held = configFile.lockSync(path);
 * try { … } finally { held.release(); }
 *
 * **The lock** is a file, made with the standard library alone (Node.js has
 * no `flock`), so homeCore and the SDKs in every language take it alike. The
 * rules (the spec is §6 of homeCore's `docs/plugin-development.md`; change
 * nothing here without it):
 *
 * - **Name**: `.<config file name>.lock` beside the config (`lockPath`).
 * - **Take**: create it, failing if it exists (`'wx'`), and write one line,
 *   `pid=<pid> at_ms=<unix ms> id=<16 hex digits>\n`. Whoever created it
 *   holds the lock. The line is for people and for the holder to know its
 *   own lock again; nothing else reads it.
 * - **Release**: delete it, if it still holds the holder's own line.
 * - **Wait**: when it exists, try again after 5 to 15 ms (picked at random
 *   each time) for up to 2 s, then log a warning and go ahead without it.
 * - **Stale**: a lock file changed more than 10 s ago (or dated more than
 *   10 s ahead) was left by a holder that died. A waiter that sees one
 *   creates `.<name>.lock.takeover` the same exclusive way, so that one
 *   waiter at a time is here; looks at the lock again; deletes it if it is
 *   still stale; deletes the takeover file; and tries to create the lock
 *   like anyone else. A takeover file that is itself 10 s old is deleted.
 * - **Holding long**: an edit holds the lock for milliseconds. A holder that
 *   could take seconds calls `refresh()` at least every 5 s.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

/**
 * Milliseconds `lock` waits for the other side. Each holds the lock for one
 * read and one write; longer means a holder that is stuck, and waiting on it
 * would hang the plugin's command handling.
 */
const WAIT_MS = 2000;

/**
 * Milliseconds a waiter pauses between tries: from this up to
 * `RETRY_SPREAD_MS` more, picked anew each time. Waiters that all paused the
 * same 10 ms fell in step with the holders, and one of them could find the
 * lock taken at every try for the whole wait.
 */
const RETRY_MS = 5;

/** See `RETRY_MS`: tries are 5 to 15 ms apart, 10 ms on average. */
const RETRY_SPREAD_MS = 10;

/** How long to pause before the next try at the lock. */
function pauseMs() {
  return RETRY_MS + Math.random() * RETRY_SPREAD_MS;
}

/**
 * A lock file not changed for this many milliseconds was left by a holder
 * that died: far above the milliseconds an edit takes, even on a slow disk.
 */
const STALE_MS = 10000;

const WINDOWS = process.platform === 'win32';

/** Windows says this of a file that is open elsewhere or being deleted. */
function refusedOnWindows(err) {
  return WINDOWS && (err.code === 'EPERM' || err.code === 'EACCES' || err.code === 'EBUSY');
}

function warn(message) {
  console.warn(`[hc-sdk] ${message}`);
}

/** Wait without yielding: for `lockSync` and the few tries of a release. */
function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * The lock file for the config file at `config`: `.<file name>.lock` beside
 * it (`config/.config.toml.lock`). homeCore uses the same.
 */
function lockPath(config) {
  const name = path.basename(config) || 'config';
  return path.join(path.dirname(config), `.${name}.lock`);
}

/** Sixteen hex digits no other holder has. */
function unique() {
  return crypto.randomBytes(8).toString('hex');
}

function ownerLine() {
  return `pid=${process.pid} at_ms=${Date.now()} id=${unique()}\n`;
}

/** Create the lock file, failing when it exists, and write `line` in it. */
function create(at, line) {
  const fd = fs.openSync(at, 'wx', 0o600);
  try {
    try {
      fs.writeSync(fd, line);
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    // Ours, and no use half-written: don't leave it in everyone's way.
    try {
      fs.unlinkSync(at);
    } catch (gone) {
      warn(`Could not delete the config lock file ${at} after failing to write it `
        + `(${gone.message}); writers take it over once it is ${STALE_MS / 1000} s old`);
    }
    throw err;
  }
}

/**
 * Whether a lock file last changed at `changedMs` was left behind. A time
 * far ahead counts too: after the clock is set back, a dead holder's lock
 * would otherwise stand until the clock caught up.
 */
function isStale(changedMs) {
  return Math.abs(Date.now() - changedMs) > STALE_MS;
}

/** Whether the file at `at` is stale; null when it is not there. */
function ageIsStale(at) {
  try {
    return isStale(fs.statSync(at).mtimeMs);
  } catch (err) {
    if (err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Take the lock file out of the way if a dead holder left it. True when the
 * lock may be free now and is worth trying at once.
 *
 * Deleting a lock that looks stale is not enough: of two waiters that both
 * saw it stale, the second would delete the lock the first had made in its
 * place a moment before. So the look and the delete are done by one waiter
 * at a time, the one that could create the takeover file beside the lock,
 * and it looks again once it has that.
 */
function clearIfStale(at) {
  let stale;
  try {
    stale = ageIsStale(at);
  } catch (_) {
    return false; // can't tell its age: wait it out
  }
  if (stale === null) return true; // released since the try that found it
  if (!stale) return false;
  const takeover = `${at}.takeover`;
  try {
    create(takeover, ownerLine());
  } catch (err) {
    if (err.code !== 'EEXIST') {
      // The lock's own folder, where creating the lock just found a file:
      // not expected, and the wait running out says what follows.
      return false;
    }
    // Another waiter is at it. Unless it died there: its takeover file is
    // then as old as a dead lock, and goes.
    try {
      if (ageIsStale(takeover)) {
        fs.unlinkSync(takeover);
        warn(`The file ${takeover} was over ${STALE_MS / 1000} s old: a writer stopped in the `
          + 'middle of taking over a dead config lock. It is deleted');
      }
    } catch (gone) {
      if (gone.code !== 'ENOENT') {
        warn(`Could not delete ${takeover}, left by a writer that stopped in the middle of `
          + `taking over a dead config lock (${gone.message}). Until it is deleted the dead `
          + `lock stands, and writers go ahead without the lock after waiting ${WAIT_MS / 1000} s`);
      }
    }
    return false;
  }
  try {
    // The second look, now that no other waiter can be between its own look
    // and its delete.
    try {
      stale = ageIsStale(at);
    } catch (_) {
      return false;
    }
    if (stale === null) return true;
    if (!stale) return false; // another waiter took it over and holds it now
    let owner = '';
    try {
      owner = fs.readFileSync(at, 'utf8').trim().slice(0, 80);
    } catch (_) {
      // Only for the log line.
    }
    try {
      fs.unlinkSync(at);
    } catch (err) {
      // Not ENOENT: Windows refuses while someone has it open; the next try sees.
      return err.code === 'ENOENT';
    }
    warn(`The config lock file ${at} was over ${STALE_MS / 1000} s old: its holder (${owner}) `
      + 'stopped without releasing it. It is taken over');
    return true;
  } finally {
    try {
      fs.unlinkSync(takeover);
    } catch (err) {
      if (err.code !== 'ENOENT') {
        warn(`Could not delete ${takeover} after taking over a dead config lock `
          + `(${err.message}). Other writers delete it once it is ${STALE_MS / 1000} s old; `
          + 'until then a dead lock is not taken over');
      }
    }
  }
}

/**
 * Held from reading the config file to writing it back. Call `release()`
 * when the file is written (in a `finally`), or use `withLock`.
 */
class ConfigLock {
  constructor(at, line) {
    this._at = at;
    this._line = line;
  }

  /**
   * Whether the lock was taken. False after the logged fallback: the edit
   * goes ahead unguarded.
   */
  get held() {
    return this._at !== null;
  }

  /**
   * Whether the lock file still holds this holder's line. It does not after
   * a waiter took the lock over as stale: the file is then someone else's
   * (or gone) and must be left alone.
   */
  _stillOwn(at, doing) {
    let found;
    try {
      found = fs.readFileSync(at, 'utf8');
    } catch (err) {
      if (err.code === 'ENOENT') {
        warn(`The config lock file ${at} is gone before it was ${doing}: it was taken over as `
          + `left behind (this holder had it for over ${STALE_MS / 1000} s) or deleted by hand. `
          + 'If another writer changed the config meanwhile, one of the two changes was lost');
      } else {
        warn(`Could not read the config lock file ${at} to check it is still this writer's `
          + `(${err.message}), so it is not ${doing}. Other writers take it over once it is `
          + `${STALE_MS / 1000} s old`);
      }
      return false;
    }
    if (found !== this._line) {
      warn(`The config lock file ${at} is another writer's now: this one held it for over `
        + `${STALE_MS / 1000} s and it was taken over as left behind. It is not ${doing}; `
        + 'if both wrote the config, one of the two changes was lost');
      return false;
    }
    return true;
  }

  /**
   * Say the holder is still at work, by setting the lock file's time to now.
   * An edit needs none of this; call it at least every 5 s from work that
   * could hold the lock for seconds, or a waiter takes the lock for one left
   * by a dead process. False (logged) when the lock is not held any more.
   */
  refresh() {
    const at = this._at;
    if (at === null || !this._stillOwn(at, 'refreshed')) return false;
    try {
      const now = new Date();
      fs.utimesSync(at, now, now);
      return true;
    } catch (err) {
      warn(`Could not refresh the config lock file ${at} (${err.message}). If this edit runs `
        + `for more than ${STALE_MS / 1000} s in all, another writer takes the lock as left `
        + 'behind and one of the two changes can be lost');
      return false;
    }
  }

  /** Let the next one in. Safe to call twice. */
  release() {
    const at = this._at;
    this._at = null;
    if (at === null || !this._stillOwn(at, 'released')) return;
    // On Windows a file someone has open (a waiter looking at it) can't be
    // deleted for that moment.
    for (let tries = 0; ; tries += 1) {
      try {
        fs.unlinkSync(at);
        return;
      } catch (err) {
        if (err.code === 'ENOENT') return;
        if (refusedOnWindows(err) && tries < 5) {
          sleepSync(pauseMs());
          continue;
        }
        warn(`Could not delete the config lock file ${at} (${err.message}). Other writers `
          + `wait ${WAIT_MS / 1000} s and go ahead without the lock until it is `
          + `${STALE_MS / 1000} s old, then take it over; it can be deleted by hand`);
        return;
      }
    }
  }
}

/**
 * One try at the lock. Returns the lock when the wait is over (held or
 * not), `true` to try again at once, `false` to try again after a pause.
 */
function attempt(config, at, line, started) {
  try {
    create(at, line);
    return new ConfigLock(at, line);
  } catch (err) {
    // Windows says "access denied" of a file that is being deleted.
    if (err.code !== 'EEXIST' && !refusedOnWindows(err)) {
      warn(`Could not create the lock file ${at} for the config file ${config} `
        + `(${err.message}). The config is changed without it; if homeCore saves this plugin's `
        + 'settings at the same moment, one of the two changes can be lost. Check that the '
        + 'folder exists and can be written');
      return new ConfigLock(null, line);
    }
  }
  if (performance.now() - started >= WAIT_MS) {
    warn(`The config file ${config} has been locked by another writer (homeCore, or this `
      + `plugin) for over ${WAIT_MS / 1000} s, far longer than an edit takes. The config is `
      + 'changed without the lock; if that writer is still at work, one of the two changes can '
      + `be lost. A lock left by a writer that died is taken over once it is ${STALE_MS / 1000} s old`);
    return new ConfigLock(null, line);
  }
  return clearIfStale(at);
}

/**
 * Take the lock for the config file at `config`, waiting up to two seconds
 * for homeCore (or another task of this plugin) to finish its own edit. The
 * event loop runs while it waits.
 *
 * Never rejects for the lock itself: when the lock file cannot be made, or
 * the other side holds it too long, that is logged and the lock returned
 * holds nothing (`held` is false), so the edit still happens, as it did
 * before there was a lock.
 *
 * @param {string} config
 * @returns {Promise<ConfigLock>}
 */
async function lock(config) {
  const at = lockPath(config);
  const line = ownerLine();
  const started = performance.now();
  for (;;) {
    const got = attempt(config, at, line, started);
    if (got instanceof ConfigLock) return got;
    if (!got) await new Promise((resolve) => { setTimeout(resolve, pauseMs()); });
  }
}

/**
 * `lock`, without yielding: nothing else in this process runs for the wait,
 * two seconds at the most. For code that is not async.
 *
 * @param {string} config
 * @returns {ConfigLock}
 */
function lockSync(config) {
  const at = lockPath(config);
  const line = ownerLine();
  const started = performance.now();
  for (;;) {
    const got = attempt(config, at, line, started);
    if (got instanceof ConfigLock) return got;
    if (!got) sleepSync(pauseMs());
  }
}

/**
 * Run `fn` with the lock held and release it after, whether `fn` returns,
 * throws or rejects. `fn` is handed the lock (for `held` and `refresh`);
 * what it returns is what this resolves to.
 *
 * @template T
 * @param {string} config
 * @param {(held: ConfigLock) => T | Promise<T>} fn
 * @returns {Promise<T>}
 */
async function withLock(config, fn) {
  const held = await lock(config);
  try {
    return await fn(held);
  } finally {
    held.release();
  }
}

/**
 * Write the config file at `file` whole: to a file beside it, then moved
 * into place, so a reader never sees half of it and a crash midway leaves
 * the old one. A file that exists keeps its permissions; a new one is the
 * owner's only, since a config holds the plugin's broker password.
 *
 * Call it with the lock held when the new text was made from the old.
 * Throws when the file cannot be written.
 *
 * @param {string} file
 * @param {string | Buffer | Uint8Array} data text is written as UTF-8
 */
function write(file, data) {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  if (!(bytes instanceof Uint8Array)) {
    throw new TypeError('configFile.write takes a string, a Buffer or a Uint8Array');
  }
  const name = path.basename(file) || 'config';
  // A name of this write's own: two tasks writing at once after the lock
  // could not be had must not write into one file.
  const tmp = path.join(path.dirname(file), `.${name}.tmp.${process.pid}.${unique()}`);
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try {
      if (!WINDOWS) {
        let mode = null;
        try {
          mode = fs.statSync(file).mode & 0o7777;
        } catch (err) {
          if (err.code !== 'ENOENT') throw err;
        }
        if (mode !== null) fs.fchmodSync(fd, mode);
      }
      let at = 0;
      while (at < bytes.length) at += fs.writeSync(fd, bytes, at);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (err) {
    // Best effort: the error thrown is the one that matters.
    try {
      fs.unlinkSync(tmp);
    } catch (gone) {
      if (gone.code !== 'ENOENT') {
        warn(`Could not remove ${tmp} after a failed write of the config file `
          + `(${gone.message}); it can be deleted by hand`);
      }
    }
    throw err;
  }
}

module.exports = {
  ConfigLock,
  lock,
  lockSync,
  withLock,
  lockPath,
  write,
  WAIT_MS,
  RETRY_MS,
  RETRY_SPREAD_MS,
  STALE_MS,
};
