/**
 * What survives a restart: the activity history and a forward that was waiting on a rate limit, quiet hours or a
 * retry. Both live in SQLite (src/db.js) instead of only in memory; store.json is not involved and is not tested
 * here. The harness below is the same shape as forwarder.test.js's, so the queue behaves exactly as it does there.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { errors } from 'telegram';
import { Activity } from '../src/activity.js';
import { Governor } from '../src/antiban.js';
import { loadQueue, openDb, saveQueue } from '../src/db.js';
import { Forwarder } from '../src/forwarder.js';
import { FakeClock, makeConfig, makeStore, mkSettings, quiet, tmpDir } from './helpers.js';

const chat = (id, title) => ({ id: String(id), title: title ?? `chat ${id}` });
const msg = (id, extra = {}) => ({ id, chatId: -100n, message: 'hello', media: null, groupedId: null, ...extra });

/** A clock whose sleeps yield to the real event loop, so virtual time only moves while the test lets it. */
function parkedClock() {
  const clock = { t: 1_700_000_000_000, sleeps: [] };
  clock.now = () => clock.t;
  clock.sleep = async (ms) => {
    clock.sleeps.push(ms);
    clock.t += ms;
    await new Promise((r) => setTimeout(r, 0));
  };
  clock.wake = () => {};
  return clock;
}

function setup({ settings = mkSettings(), fwdOpts = {}, clock = new FakeClock(), seedQueue = null, onClient = null } = {}) {
  const store = makeStore(makeConfig());
  const acc = store.upsertAccount({ userId: 1, phone: '+1', username: 'a', name: 'A', session: 's' });
  const rule = store.addRule({ accountId: acc.id, sources: [chat(-100, 'News')], destinations: [chat(-200, 'Archive')] });
  if (fwdOpts.queueDb && seedQueue) saveQueue(fwdOpts.queueDb, acc.id, seedQueue({ acc, rule, clock })); // a queue left behind by a previous run
  const governor = new Governor({ getSettings: () => settings, now: () => clock.now(), random: () => 0.5 });
  const forwarded = [];
  const client = {
    handlers: [],
    addEventHandler(cb, b) { this.handlers.push({ cb, b }); },
    removeEventHandler(cb) { this.handlers = this.handlers.filter((h) => h.cb !== cb); },
    async getInputEntity(id) { return { peer: id }; },
    async getDialogs() { return []; },
    async forwardMessages(peer, opts) {
      if (client.gate) await client.gate; // lets a test hold a send in flight while a second forward joins the queue
      const err = typeof client.failWith === 'function' ? client.failWith(peer, opts) : client.failWith;
      if (err) throw err;
      forwarded.push({ peer, at: clock.now(), ...opts });
      return [opts.messages.map((m, i) => ({ id: 9000 + m.id + i }))];
    },
  };
  const activity = new Activity();
  const fwd = new Forwarder({ accountId: acc.id, client, store, activity, governor, getSettings: () => settings, clock, albumWaitMs: 15, log: quiet, ...fwdOpts });
  if (onClient) onClient(client);
  fwd.attach();
  return { store, acc, rule, client, forwarded, activity, fwd, clock, governor, settings };
}

// ---- the activity history -------------------------------------------------------------------

test('the activity history survives the process that wrote it', () => {
  const db = openDb(path.join(tmpDir(), 'fwd.sqlite'));
  const a1 = new Activity(3, db);
  for (let i = 1; i <= 5; i++) a1.push({ kind: 'sent', n: i });
  assert.equal(a1.list(10).length, 3, 'the ring keeps its cap in memory');
  const a2 = new Activity(3, db);
  assert.deepEqual(a2.list(10), a1.list(10), 'and what it capped is exactly what comes back');
  assert.equal(a2.list(10)[0].n, 5, 'newest first, the way the dashboard reads history');
  const a3 = new Activity(3);
  assert.equal(a3.list(10).length, 0, 'without a database there is no history, as before');
  db.close();
});

// ---- the saved queue -------------------------------------------------------------------------

test('the saved queue is a whole-blob replacement, kept per account', () => {
  const db = openDb(path.join(tmpDir(), 'fwd.sqlite'));
  const item = { chatId: '-100', msgs: [{ id: 1, message: 'hello' }], ruleId: 'r1' };
  saveQueue(db, 'acc-1', [item]);
  saveQueue(db, 'acc-2', [{ chatId: '-200', msgs: [{ id: 2 }] }]);
  assert.deepEqual(loadQueue(db, 'acc-1'), [item]);
  assert.equal(loadQueue(db, 'acc-2').length, 1, 'one account\'s queue is never another\'s');
  saveQueue(db, 'acc-1', []);
  assert.deepEqual(loadQueue(db, 'acc-1'), [], 'an emptied queue saves as empty, not as a missing row');
  assert.deepEqual(loadQueue(db, 'no-such-account'), []);
  db.close();
});

test('a forward waiting on a flood wait survives a restart, and goes out once resumed', async () => {
  const db = openDb(path.join(tmpDir(), 'fwd.sqlite'));
  // the waits below are an hour long, so this route gets a longer queue-age cap than the default: the point of the
  // test is the wait surviving, not the stale-drop rule (which forwarder.test.js covers on its own)
  const settings = mkSettings({ maxQueueAgeMin: 600 });
  const clock = parkedClock(); // virtual time only moves when the pump sleeps, and each sleep yields to real time
  const seedQueue = ({ acc, rule }) => [
    { chatId: '-100', msgs: [{ id: 1, message: 'hello' }], ruleId: rule.id, ruleName: rule.name ?? rule.id, destId: '-200', destTitle: 'Archive', srcTitle: 'News', preview: 'hello', mode: 'forward', convertAmazon: false, linkStyle: 'tag', facebookAccount: null, postedBy: acc.id, enqueuedAt: clock.t, deadline: clock.t + 600 * 60_000, attempts: 1, notBefore: clock.t + 3_600_000 },
  ];
  const { acc, rule, client, forwarded, activity, fwd } = setup({ settings, clock, fwdOpts: { queueDb: db }, seedQueue });

  assert.equal(fwd.snapshot().queued, 1, 'the wait left behind by the previous run comes back when the account starts');
  const saved = loadQueue(db, acc.id);
  assert.equal(saved.length, 1, 'and it is the saved copy, not only a memory');
  assert.equal(saved[0].msgs[0].id, 1, 'with the message it is waiting to send');

  // a second forward joins, hits a flood wait and is parked with it: the save follows every membership change
  client.failWith = () => new errors.FloodWaitError({ capture: 3600 });
  await fwd.accept({ chatId: '-100', msgs: [msg(2)], ruleId: rule.id, ruleName: rule.name ?? rule.id, destId: '-200', destTitle: 'Archive', srcTitle: 'News', preview: 'hello', mode: 'forward', convertAmazon: false, linkStyle: 'tag', facebookAccount: null, postedBy: acc.id, owner: fwd, enqueuedAt: 0, deadline: 0, attempts: 0, notBefore: 0 });
  // the row holds 2 items the moment the forward joins; what marks the flood having parked it is the retry time
  const parkedBy = Date.now() + 2000;
  let parked = loadQueue(db, acc.id);
  while (!parked.every((it) => it.notBefore > 0) && Date.now() < parkedBy) {
    await new Promise((r) => setTimeout(r, 5)); // let the pump pick, fail, retry and park — in virtual time
    parked = loadQueue(db, acc.id);
  }
  assert.equal(parked.length, 2, 'the parked retry is saved next to the seeded wait');
  assert.ok(parked.every((it) => it.msgs.length === 1), 'saved as the id-and-text records a resume can send');
  fwd.detach(); // the process dies here

  // the account runs again. Its governor is still cooling down from the flood, which keeps the resumed queue
  // parked, so the test can look at it before the pump is able to send anything.
  const g2 = new Governor({ getSettings: () => settings, now: () => clock.now(), random: () => 0.5 });
  g2.noteFlood(3600);
  const fwd2 = new Forwarder({ accountId: acc.id, client, store: fwd.store, activity, governor: g2, getSettings: () => settings, clock, queueDb: db, log: quiet });
  fwd2.attach();
  assert.equal(fwd2.snapshot().queued, 2, 'both waits come back with the queue');

  client.failWith = null;
  clock.t += 100 * 60_000; // past the cooldown; both items are still inside their 600-minute deadlines
  await fwd2.drain({ timeoutMs: 800 });
  assert.deepEqual(forwarded.map((f) => f.messages[0]).sort(), [1, 2], 'and both go out once resumed, by message id');
  assert.ok(forwarded.every((f) => f.fromPeer === '-100'), 'from the chat they came from');
  assert.equal(loadQueue(db, acc.id).length, 0, 'sending clears the saved copy');
  assert.equal(activity.list().filter((a) => a.kind === 'sent').length, 2, 'each send is reported like any other');
  db.close();
});
test('a dead session takes the whole saved queue with it, not just the message that failed', async () => {
  const db = openDb(path.join(tmpDir(), 'fwd.sqlite'));
  const clock = parkedClock();
  let release;
  const gate = new Promise((r) => (release = r));
  const seedQueue = ({ acc, rule }) => [
    { chatId: '-100', msgs: [{ id: 1, message: 'hello' }], ruleId: rule.id, ruleName: rule.name ?? rule.id, destId: '-200', destTitle: 'Archive', srcTitle: 'News', preview: 'hello', mode: 'forward', convertAmazon: false, linkStyle: 'tag', facebookAccount: null, postedBy: acc.id, enqueuedAt: clock.t, deadline: clock.t + 60_000, attempts: 0, notBefore: 0 },
  ];
  const { acc, rule, client, activity, fwd } = setup({ clock, fwdOpts: { queueDb: db }, seedQueue, onClient: (c) => { c.gate = gate; } });

  await new Promise((r) => setTimeout(r, 20)); // the seeded forward is picked and held in its send by the gate
  client.failWith = () => Object.assign(new Error('session gone'), { errorMessage: 'AUTH_KEY_UNREGISTERED' });
  await fwd.accept({ chatId: '-100', msgs: [{ id: 2, message: 'again' }], ruleId: rule.id, ruleName: rule.name ?? rule.id, destId: '-200', destTitle: 'Archive', srcTitle: 'News', preview: 'again', mode: 'forward', convertAmazon: false, linkStyle: 'tag', facebookAccount: null, postedBy: acc.id, owner: fwd, enqueuedAt: 0, deadline: 0, attempts: 0, notBefore: 0 });
  assert.equal(loadQueue(db, acc.id).length, 1, 'the second forward waits in the saved queue while the first is in flight');

  release(); // the held send now fails with a dead session
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(loadQueue(db, acc.id).length, 0, 'a dead session does not resume its waiting forwards after a restart');
  assert.equal(fwd.snapshot().queued, 0, 'and neither does it keep them in memory');
  assert.ok(activity.list().some((a) => a.kind === 'failed'), 'the failure is reported like any other');
  db.close();
});
