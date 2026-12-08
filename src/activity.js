/**
 * The ring buffer of recent forwarding events (shown in the dashboard), and a live feed of what is happening,
 * so the dashboard can show a message arriving and leaving at the moment it does instead of at its next refresh.
 * With a database (see db.js) the ring is also written to disk, so after a restart the dashboard shows the history
 * of the previous run instead of an empty feed; the live feed itself is always in memory.
 */
import { appendActivity, recentActivity } from './db.js';

export class Activity {
  #items = [];
  #max;
  #db = null;
  #listeners = new Set();

  constructor(max = 200, db = null) {
    this.#max = max;
    this.#db = db;
    if (db) this.#items = recentActivity(db, max);
  }

  push(entry) {
    const item = { ts: Date.now(), ...entry };
    this.#items.push(item);
    if (this.#items.length > this.#max) this.#items.shift();
    if (this.#db) {
      // the feed is a courtesy: a database that refuses a write must not stop the forwarding it describes
      try {
        appendActivity(this.#db, item, this.#max);
      } catch {
        /* keep the in-memory ring going */
      }
    }
    this.#publish({ type: 'activity', entry: item });
  }

  /**
   * A message that matched a route and is now waiting to be sent. It is not kept in the list (the outcome is, with
   * `push`); it only lets a screen show the message coming in. Carries no message text.
   */
  arrived(info) {
    this.#publish({ type: 'arrived', ts: Date.now(), ...info });
  }

  list(limit = 100) {
    return this.#items.slice(-limit).reverse();
  }

  /** Calls `fn(event)` for everything that happens from now on. Returns the function that stops it. */
  subscribe(fn) {
    this.#listeners.add(fn);
    return () => this.#listeners.delete(fn);
  }

  get subscribers() {
    return this.#listeners.size;
  }

  #publish(event) {
    for (const fn of [...this.#listeners]) {
      try {
        fn(event);
      } catch {
        /* a listener that breaks (a closed connection) must not stop the others, or the forwarding itself */
      }
    }
  }
}
