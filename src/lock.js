/**
 * Single-instance lock for a data directory.
 *
 * Why it matters: a Telegram session string must be used by ONE process. If two instances run the same
 * session, Telegram detects the duplicate and revokes the key (AUTH_KEY_DUPLICATED) — the account is
 * logged out for good. The lock refuses to start a second instance on the same DATA_DIR.
 *
 * The lock file holds { pid, host, token }. A heartbeat keeps its mtime fresh. It is treated as stale when
 *   - its mtime is older than `staleMs` (holder crashed / hung), or
 *   - the holder is on this host and its pid is gone, or
 *   - the pid is our own (a container restarting with pid 1 finds its previous run's lock).
 * If the lock is taken over from under a running instance, that instance learns about it on its next
 * heartbeat (`onLost`) and must stop.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';

export class LockError extends Error {
  constructor(message, holder) {
    super(message);
    this.name = 'LockError';
    this.holder = holder;
  }
}

function defaultPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === 'EPERM';
  }
}

function readLock(file) {
  try {
    const stat = fs.statSync(file);
    let info = null;
    try {
      info = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      /* unreadable content: judged by age only */
    }
    return { info, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

export function acquireLock(file, { force = false, staleMs = 30_000, heartbeatMs = 10_000, now = Date.now, pidAlive = defaultPidAlive, hostname = os.hostname(), onLost = () => {} } = {}) {
  const token = crypto.randomBytes(12).toString('hex');
  const body = () => JSON.stringify({ pid: process.pid, host: hostname, token, startedAt: new Date(now()).toISOString() });

  try {
    fs.writeFileSync(file, body(), { flag: 'wx', mode: 0o600 });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    const existing = readLock(file);
    if (existing) {
      const { info, mtimeMs } = existing;
      const age = now() - mtimeMs;
      const ours = info?.pid === process.pid;
      const sameHostDead = info?.host === hostname && info?.pid && !pidAlive(info.pid);
      const stale = age > staleMs || sameHostDead || ours;
      if (!stale && !force) {
        throw new LockError(
          `Another instance (pid ${info?.pid ?? '?'} on ${info?.host ?? '?'}) is already using this data directory (lock refreshed ${Math.round(age / 1000)}s ago). ` +
            'Running two instances with the same Telegram sessions makes Telegram revoke them. Stop the other instance, or start with --force-unlock if you are sure it is gone.',
          info,
        );
      }
    }
    fs.writeFileSync(file, body(), { mode: 0o600 });
  }

  let lost = false;
  const timer = setInterval(() => {
    if (lost) return;
    const cur = readLock(file);
    if (!cur || (cur.info && cur.info.token !== token)) {
      lost = true;
      clearInterval(timer);
      onLost(cur?.info ?? null);
      return;
    }
    try {
      const t = new Date(now());
      fs.utimesSync(file, t, t);
    } catch {
      /* transient FS error: try again next beat */
    }
  }, heartbeatMs);
  timer.unref();

  return {
    token,
    release() {
      clearInterval(timer);
      const cur = readLock(file);
      if (cur?.info?.token === token) {
        try {
          fs.unlinkSync(file);
        } catch {
          /* already gone */
        }
      }
    },
  };
}
