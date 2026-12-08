/**
 * The SQLite half of the app's memory: the activity feed's history and each account's pending forward queue, so a
 * restart does not wipe what happened or what is still waiting to go out. node:sqlite ships with Node 22 — no
 * dependency added — and is synchronous, like the rest of the file-backed state here.
 *
 * The store (store.json) stays as it was: accounts, rules and settings are configuration-shaped data, and the
 * encrypted blobs inside it are not SQLite's business. This file holds only what used to be lost on every restart:
 * the activity ring buffer, and the queue of forwards waiting on rate limits, quiet hours or a retry.
 *
 * The queue is one JSON blob per account, rewritten whenever its membership changes. The queue is small (bounded by
 * the anti-ban cap) and changes a few times a minute at most, so a whole-blob write is cheaper to reason about than
 * tracking row ids for every item — and a crash mid-write leaves the last saved queue, never a half queue.
 */
import fs from 'node:fs';
import path from 'node:path';

// node:sqlite is experimental on Node 22 and says so once per process; for an app that ships with it, that line in
// the journal is noise. Filter exactly that warning — and only when it is about SQLite — and let every other
// warning through untouched.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = (warning, ...rest) => {
  const first = rest[0];
  const name = typeof first === 'string' ? first : first?.name;
  if (name === 'ExperimentalWarning' && String(warning).includes('SQLite')) return;
  return emitWarning(warning, ...rest);
};

// node:sqlite needs Node 22.5+. Where it is missing — the Android build embeds Node 18 — the JSON backend
// below takes over. It stores the same two tables as one small file with the same crash posture (write to a
// temp file, rename over the old one), so neither the history nor a pending queue is ever half-written.
let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  /* no node:sqlite here — JsonDb below is used instead */
}

class JsonDb {
  constructor(file) {
    this.file = file;
    this.state = { nextId: 1, activity: [], queue: {} };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      const saved = JSON.parse(fs.readFileSync(`${file}.json`, 'utf8'));
      if (saved && Array.isArray(saved.activity) && saved.queue && typeof saved.queue === 'object') this.state = saved;
    } catch {
      /* first run, or a file that cannot be read: start empty rather than refuse to boot */
    }
  }
  /** No schema to create — the JSON file *is* the storage. */
  exec() {}
  close() {}
  #flush() {
    const tmp = `${this.file}.json.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state));
    fs.renameSync(tmp, `${this.file}.json`); // atomic: a crash mid-write leaves the last good file, never a half one
  }
  append(item, max) {
    this.state.activity.push({ id: this.state.nextId++, ts: item.ts, data: JSON.stringify(item) });
    if (this.state.activity.length > max) this.state.activity.splice(0, this.state.activity.length - max); // keep the newest `max`
    this.#flush();
  }
  recent(limit) {
    // oldest first, matching the SQL path below (ORDER BY id DESC … then .reverse()): the newest `limit`, in the
    // order the dashboard renders history in. The state array is kept in id order, so the tail is exactly that.
    return this.state.activity.slice(-limit).map((r) => JSON.parse(r.data));
  }
  save(account, items) {
    this.state.queue[account] = { data: JSON.stringify(items), updated_at: Date.now() };
    this.#flush();
  }
  load(account) {
    const row = this.state.queue[account];
    return row ? JSON.parse(row.data) : [];
  }
}

export function openDb(file) {
  if (!DatabaseSync) return new JsonDb(file);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS activity (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      data TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS queue (
      account TEXT PRIMARY KEY,
      data TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  // The same posture as store.json (mode 600, owner only): the queue holds message text and the history holds
  // previews. SQLite cannot be opened with a mode, and the WAL/sidecar files appear on first write, so take what
  // is there after the schema statements above have run. Best effort: a mode that cannot be set is a warning at
  // worst, never a reason the app will not start.
  for (const f of [file, `${file}-wal`, `${file}-shm`]) {
    try {
      fs.chmodSync(f, 0o600);
    } catch {
      /* not created yet, or not this process to change */
    }
  }
  return db;
}

/** Append one activity entry, keeping only the newest `max` of them. */
export function appendActivity(db, item, max) {
  if (db instanceof JsonDb) return db.append(item, max);
  db.prepare('INSERT INTO activity (ts, data) VALUES (?, ?)').run(item.ts, JSON.stringify(item));
  db.prepare('DELETE FROM activity WHERE id NOT IN (SELECT id FROM activity ORDER BY id DESC LIMIT ?)').run(max);
}

/** The newest entries, oldest first — the order the dashboard shows history in. */
export function recentActivity(db, limit) {
  if (db instanceof JsonDb) return db.recent(limit);
  const rows = db.prepare('SELECT data FROM activity ORDER BY id DESC LIMIT ?').all(limit);
  return rows.map((r) => JSON.parse(r.data)).reverse();
}

/** Replace the saved queue of one account with `items` (already serialised, no live references). */
export function saveQueue(db, account, items) {
  if (db instanceof JsonDb) return db.save(account, items);
  db.prepare(
    'INSERT INTO queue (account, data, updated_at) VALUES (?, ?, ?) ON CONFLICT(account) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at',
  ).run(account, JSON.stringify(items), Date.now());
}

/** The saved queue of one account, or [] when it never saved one. */
export function loadQueue(db, account) {
  if (db instanceof JsonDb) return db.load(account);
  const row = db.prepare('SELECT data FROM queue WHERE account = ?').get(account);
  return row ? JSON.parse(row.data) : [];
}