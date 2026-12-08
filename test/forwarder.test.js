import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errors } from 'telegram';
import { Activity } from '../src/activity.js';
import { Governor } from '../src/antiban.js';
import { Forwarder } from '../src/forwarder.js';
import { FakeClock, makeConfig, makeStore, mkSettings, quiet } from './helpers.js';

const chat = (id, title) => ({ id: String(id), title: title ?? `chat ${id}` });
const rpc = (code) => new errors.RPCError(code, undefined, 400);

function setup({ rule: ruleOverrides = {}, settings = mkSettings(), destinations, fwdOpts = {}, seed } = {}) {
  const store = makeStore(makeConfig());
  seed?.(store); // things the rule validation needs to already exist (a Facebook account a route names)
  const acc = store.upsertAccount({ userId: 1, phone: '+1', username: 'a', name: 'A', session: 's' });
  const rule = store.addRule({
    accountId: acc.id,
    sources: [chat(-100, 'News')],
    destinations: destinations ?? [chat(-200, 'Archive')],
    ...ruleOverrides,
  });
  const clock = new FakeClock();
  const governor = new Governor({ getSettings: () => settings, now: () => clock.now(), random: () => 0.5 });
  const forwarded = [];
  const client = {
    handlers: [],
    resolveFails: 0,
    warmed: 0,
    calls: 0,
    addEventHandler(cb, b) { this.handlers.push({ cb, b }); },
    removeEventHandler(cb) { this.handlers = this.handlers.filter((h) => h.cb !== cb); },
    async getInputEntity(id) {
      if (client.alwaysUnresolvable) throw new Error('Could not find the input entity');
      if (client.resolveFails > 0) { client.resolveFails--; throw new Error('Could not find the input entity'); }
      return { peer: id };
    },
    async getDialogs() { client.warmed++; return []; },
    async forwardMessages(peer, opts) {
      if (client.gate) await client.gate;
      client.calls++;
      const err = typeof client.failWith === 'function' ? client.failWith(peer, opts) : client.failWith;
      if (err) throw err;
      forwarded.push({ peer, at: clock.now(), ...opts });
      return [opts.messages.map((m, i) => ({ id: 9000 + m.id + i }))];
    },
  };
  const activity = new Activity();
  const fwd = new Forwarder({ accountId: acc.id, client, store, activity, governor, getSettings: () => settings, clock, albumWaitMs: 15, log: quiet, ...fwdOpts });
  fwd.attach();
  return { store, acc, rule, client, forwarded, activity, fwd, clock, governor, settings };
}

const msg = (id, extra = {}) => ({ id, chatId: -100n, message: 'hello', media: null, groupedId: null, ...extra });
const ev = (m) => ({ message: m });
const kinds = (activity) => activity.list().reverse().map((a) => a.kind);

// ---- core behaviour -------------------------------------------------------------------

test('forwards a matching message and records activity + stats', async () => {
  const { fwd, forwarded, activity, rule } = setup();
  await fwd.handleEvent(ev(msg(1)));
  await fwd.drain();
  assert.equal(forwarded.length, 1);
  assert.deepEqual(forwarded[0].peer, { peer: '-200' });
  assert.equal(forwarded[0].dropAuthor, false);
  assert.equal(forwarded[0].messages[0].id, 1);
  assert.equal(activity.list()[0].ok, true);
  assert.equal(activity.list()[0].kind, 'sent');
  assert.equal(fwd.getStats(rule.id).forwarded, 1);
});

test('copy mode drops the author header', async () => {
  const { fwd, forwarded } = setup({ rule: { mode: 'copy' } });
  await fwd.handleEvent(ev(msg(1)));
  await fwd.drain();
  assert.equal(forwarded[0].dropAuthor, true);
});

test('ignores other chats, disabled rules, and filtered-out messages', async () => {
  const { fwd, forwarded, store, rule } = setup({ rule: { filters: { include: 'btc', exclude: 'scam' } } });
  await fwd.handleEvent(ev(msg(1, { chatId: -999n })));
  await fwd.handleEvent(ev(msg(2, { message: 'eth news' })));
  await fwd.handleEvent(ev(msg(3, { message: 'BTC scam alert' })));
  await fwd.handleEvent(ev(msg(4, { message: 'BTC up' })));
  await fwd.drain();
  assert.deepEqual(forwarded.map((f) => f.messages[0].id), [4]);

  store.updateRule(rule.id, { enabled: false });
  await fwd.handleEvent(ev(msg(5, { message: 'BTC again' })));
  await fwd.drain();
  assert.equal(forwarded.length, 1, 'disabled rule is skipped immediately, no restart needed');
});

test('a rule disabled while a message is queued does not send it', async () => {
  const { fwd, forwarded, store, rule, client } = setup();
  let release;
  client.gate = new Promise((r) => (release = r));
  await fwd.handleEvent(ev(msg(1)));          // in flight, blocked on the gate
  await fwd.handleEvent(ev(msg(2)));          // waiting in the queue
  store.updateRule(rule.id, { enabled: false });
  release();
  await fwd.drain();
  assert.deepEqual(forwarded.map((f) => f.messages[0].id), [1], 'only the in-flight one went out');
});

test('a destination removed from the rule while a message is queued is not sent to', async () => {
  const { fwd, forwarded, store, rule, client } = setup();
  let release;
  client.gate = new Promise((r) => (release = r));
  await fwd.handleEvent(ev(msg(1)));
  await fwd.handleEvent(ev(msg(2)));
  store.updateRule(rule.id, { destinations: [chat(-999, 'Elsewhere')] });
  release();
  await fwd.drain();
  assert.deepEqual(forwarded.map((f) => f.peer.peer), ['-200'], 'the queued copy for the old destination was discarded');
});

test('a rule deleted while a message is queued does not send it (and nothing crashes)', async () => {
  const { fwd, forwarded, store, rule, client } = setup();
  const errors_ = [];
  fwd.log = { ...quiet, error: (...a) => errors_.push(a) };
  let release;
  client.gate = new Promise((r) => (release = r));
  await fwd.handleEvent(ev(msg(1)));
  await fwd.handleEvent(ev(msg(2)));
  store.removeRule(rule.id);
  release();
  await fwd.drain();
  assert.deepEqual(forwarded.map((f) => f.messages[0].id), [1]);
  assert.deepEqual(errors_, [], 'no swallowed crash');
});

test('media-only rule: web-page previews count as text, photos as media', async () => {
  const { fwd, forwarded } = setup({ rule: { filters: { content: 'media' } } });
  await fwd.handleEvent(ev(msg(1, { media: { className: 'MessageMediaWebPage' } })));
  await fwd.handleEvent(ev(msg(2, { message: '', media: { className: 'MessageMediaPhoto' } })));
  await fwd.drain();
  assert.deepEqual(forwarded.map((f) => f.messages[0].id), [2]);
});

test('albums are forwarded together in one call, in id order', async () => {
  const { fwd, forwarded } = setup();
  const photo = (id) => msg(id, { message: id === 12 ? 'caption' : '', media: { className: 'MessageMediaPhoto' }, groupedId: 777n });
  await fwd.handleEvent(ev(photo(12)));
  await fwd.handleEvent(ev(photo(11)));
  await fwd.handleEvent(ev(photo(13)));
  await fwd.drain();
  assert.equal(forwarded.length, 1);
  assert.deepEqual(forwarded[0].messages.map((m) => m.id), [11, 12, 13]);
});

test('duplicate delivery of the same update is forwarded once', async () => {
  const { fwd, forwarded } = setup();
  await fwd.handleEvent(ev(msg(1)));
  await fwd.handleEvent(ev(msg(1)));
  await fwd.drain();
  assert.equal(forwarded.length, 1);
});

test('loop guard: even with a cycle that got past validation, our own posts are never re-forwarded', async () => {
  // The rule validator rejects A→B + B→A, so build the cycle by hand (e.g. an edited store.json).
  const cycle = [
    { id: 'r1', accountId: 'acc', enabled: true, mode: 'forward', filters: {}, name: 'A→B', sources: [chat('-100', 'A')], destinations: [chat('-200', 'B')] },
    { id: 'r2', accountId: 'acc', enabled: true, mode: 'forward', filters: {}, name: 'B→A', sources: [chat('-200', 'B')], destinations: [chat('-100', 'A')] },
  ];
  const settings = mkSettings();
  const clock = new FakeClock();
  const forwarded = [];
  const client = {
    addEventHandler() {}, removeEventHandler() {},
    async getInputEntity(id) { return { peer: id }; },
    async getDialogs() { return []; },
    async forwardMessages(peer, opts) { forwarded.push({ peer, ids: opts.messages.map((m) => m.id) }); return [[{ id: 9001 }]]; },
  };
  const store = { listRules: () => cycle, getRule: (id) => cycle.find((r) => r.id === id) };
  const governor = new Governor({ getSettings: () => settings, now: () => clock.now() });
  const fwd = new Forwarder({ accountId: 'acc', client, store, activity: new Activity(), governor, getSettings: () => settings, clock, log: quiet });

  await fwd.handleEvent(ev(msg(1)));                         // A → B (we post id 9001 in B)
  await fwd.drain();
  await fwd.handleEvent(ev(msg(9001, { chatId: -200n })));   // Telegram echoes our post back from B
  await fwd.drain();

  assert.equal(forwarded.length, 1, 'echo of our own post must not bounce back to A');
  assert.deepEqual(forwarded[0].peer, { peer: '-200' });
});

test('detach removes the event handler', () => {
  const { fwd, client } = setup();
  assert.equal(client.handlers.length, 1);
  fwd.detach();
  assert.equal(client.handlers.length, 0);
});

// ---- anti-ban: pacing & limits -----------------------------------------------------------

test('sends are spaced by the configured delay instead of going out as a burst', async () => {
  const { fwd, forwarded } = setup({ settings: mkSettings({ minDelayMs: 2000, maxDelayMs: 2000 }) });
  for (const id of [1, 2, 3]) await fwd.handleEvent(ev(msg(id)));
  await fwd.drain();
  assert.deepEqual(forwarded.map((f) => f.messages[0].id), [1, 2, 3], 'order preserved');
  assert.ok(forwarded[1].at - forwarded[0].at >= 2000);
  assert.ok(forwarded[2].at - forwarded[1].at >= 2000);
});

test('per-minute cap: never more than N sends inside any 60 s window', async () => {
  const { fwd, forwarded } = setup({ settings: mkSettings({ perMinute: 2 }) });
  for (const id of [1, 2, 3, 4, 5]) await fwd.handleEvent(ev(msg(id)));
  await fwd.drain();
  assert.equal(forwarded.length, 5, 'nothing is lost, just delayed');
  for (let i = 0; i + 2 < forwarded.length; i++) {
    assert.ok(forwarded[i + 2].at - forwarded[i].at >= 60_000, `sends ${i}..${i + 2} fit in one minute`);
  }
});

test('with proactive pacing off the spacing disappears, but flood protection stays on', async () => {
  const { fwd, forwarded, governor } = setup({ settings: mkSettings({ enabled: false, minDelayMs: 5000, maxDelayMs: 5000 }) });
  await fwd.handleEvent(ev(msg(1)));
  await fwd.handleEvent(ev(msg(2)));
  await fwd.drain();
  assert.equal(forwarded[1].at, forwarded[0].at, 'no artificial delay');

  governor.noteFlood(5);
  const before = forwarded[1].at;
  await fwd.handleEvent(ev(msg(3)));
  await fwd.drain();
  assert.ok(forwarded[2].at - before >= 5000, 'still waits out Telegram\'s flood wait');
});

test('the same message goes to the same chat once, even if two rules match', async () => {
  const { fwd, forwarded, store, acc } = setup();
  store.addRule({ accountId: acc.id, sources: [chat(-100, 'News')], destinations: [chat(-200, 'Archive')], mode: 'copy' });
  await fwd.handleEvent(ev(msg(1)));
  await fwd.drain();
  assert.equal(forwarded.length, 1);
});

test('a full queue drops the OLDEST waiting messages and says so', async () => {
  const { fwd, forwarded, client, activity } = setup({ settings: mkSettings({ maxQueue: 10 }) });
  let release;
  client.gate = new Promise((r) => (release = r));
  for (let id = 1; id <= 15; id++) await fwd.handleEvent(ev(msg(id)));   // #1 in flight, 14 queued, cap 10
  release();
  await fwd.drain();

  const dropped = activity.list().filter((a) => a.kind === 'dropped');
  assert.equal(dropped.length, 4);
  assert.match(dropped[0].error, /queue is full/i);
  assert.deepEqual(forwarded.map((f) => f.messages[0].id), [1, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15]);
});

test('quiet hours hold messages until the window ends (and they are not aged out meanwhile)', async () => {
  // FakeClock starts at 22:13:20 UTC; quiet window 22:00–23:00 UTC.
  const settings = mkSettings({ quietHours: { enabled: true, start: '22:00', end: '23:00', timezone: 'UTC' } });
  const { fwd, forwarded, activity } = setup({ settings });
  await fwd.handleEvent(ev(msg(1)));
  await fwd.drain();
  assert.equal(forwarded.length, 1);
  assert.ok(forwarded[0].at >= 1_700_002_800_000, 'sent only after 23:00 UTC');
  assert.equal(activity.list()[0].kind, 'sent');
});

// ---- anti-ban: reacting to Telegram ----------------------------------------------------------

test('FloodWait: the account pauses for longer than asked, retries, then slows down', async () => {
  const { fwd, forwarded, activity, governor, clock, client } = setup();
  const t0 = clock.now();
  let n = 0;
  client.failWith = () => (n++ === 0 ? new errors.FloodWaitError({ capture: 3 }) : null);
  await fwd.handleEvent(ev(msg(1)));
  await fwd.drain();

  assert.deepEqual(kinds(activity), ['held', 'sent']);
  assert.equal(forwarded.length, 1, 'the message is retried, not lost');
  // 3s ask ×1.2 = 3.6s, + 5s fixed margin + 50% of a 10s jitter window (random fixed at .5 in tests)
  assert.equal(forwarded[0].at - t0, 3600 + 5000 + 5000, 'waited longer than asked, with a margin');
  assert.equal(governor.slowFactor(), 2, 'pacing is halved for a while afterwards');
});

test('repeated floods give up after 3 attempts and escalate the cooldown', async () => {
  const { fwd, forwarded, activity, governor, client } = setup();
  client.failWith = () => new errors.FloodWaitError({ capture: 1 });
  await fwd.handleEvent(ev(msg(1)));
  await fwd.drain();
  assert.deepEqual(kinds(activity), ['held', 'held', 'failed']);
  assert.match(activity.list()[0].error, /Gave up/);
  assert.equal(forwarded.length, 0);
  assert.equal(governor.slowFactor(), 8, 'three strikes → ×8 slower');
});

test('PEER_FLOOD: long cooldown; stale messages are dropped rather than sent hours later', async () => {
  const { fwd, forwarded, activity, governor, clock, client } = setup();
  client.failWith = () => rpc('PEER_FLOOD');
  await fwd.handleEvent(ev(msg(1)));
  await fwd.drain();
  assert.deepEqual(kinds(activity), ['held', 'dropped']);
  assert.equal(forwarded.length, 0);
  assert.equal(client.calls, 1, 'did not keep hammering Telegram');
  assert.ok(governor.snapshot().cooldownUntil - clock.now() > 0, 'cooldown (1h) still in force');
  assert.match(governor.snapshot().cooldownReason, /PEER_FLOOD/);
});

test('SlowMode in one chat delays only that chat; other destinations carry on', async () => {
  const { fwd, forwarded, clock, client } = setup({ destinations: [chat(-200, 'Slow group'), chat(-300, 'Normal group')] });
  const t0 = clock.now();
  let slowed = false;
  client.failWith = (peer) => (peer.peer === '-200' && !slowed ? ((slowed = true), new errors.SlowModeWaitError({ capture: 10 })) : null);
  await fwd.handleEvent(ev(msg(1)));
  await fwd.drain();
  assert.deepEqual(forwarded.map((f) => f.peer.peer), ['-300', '-200'], 'normal chat first, slow chat after its wait');
  assert.ok(forwarded[1].at - t0 >= 10_000);
});

test('a chat that rejects us 3 times in a row is muted instead of hammered', async () => {
  const { fwd, activity, governor, client } = setup();
  client.failWith = () => rpc('CHAT_WRITE_FORBIDDEN');
  for (const id of [1, 2, 3]) {
    await fwd.handleEvent(ev(msg(id)));
    await fwd.drain();
  }
  assert.equal(client.calls, 3);
  assert.ok(activity.list().some((a) => a.kind === 'held' && /pausing it/.test(a.error)), 'user is told it was muted');
  assert.deepEqual(governor.snapshot().mutedChats.map((m) => m.id), ['-200']);

  await fwd.handleEvent(ev(msg(4)));
  await fwd.drain();
  assert.equal(client.calls, 3, 'no further attempts while muted');
  assert.equal(activity.list()[0].kind, 'dropped');
});

test('a dead session stops forwarding and notifies the owner', async () => {
  const { fwd, client, store, acc } = setup();
  let fatal = null;
  client.failWith = () => rpc('AUTH_KEY_UNREGISTERED');
  const fwd2 = new Forwarder({ accountId: acc.id, client, store, activity: new Activity(), governor: new Governor({ getSettings: () => mkSettings() }), getSettings: () => mkSettings(), clock: new FakeClock(), onFatal: (e) => (fatal = e), log: quiet });
  fwd.detach();
  fwd2.attach();
  await fwd2.handleEvent(ev(msg(1)));
  await fwd2.drain();
  assert.equal(fatal?.errorMessage, 'AUTH_KEY_UNREGISTERED');
});

test('several unresolvable chats still cost only ONE dialog reload (reload is rate-limited)', async () => {
  const { fwd, client, activity } = setup({ destinations: [chat(-200, 'Gone 1'), chat(-300, 'Gone 2'), chat(-400, 'Gone 3')] });
  client.alwaysUnresolvable = true;
  await fwd.handleEvent(ev(msg(1)));
  await fwd.drain();
  assert.equal(client.warmed, 1, 'getDialogs is expensive and rate-limited by Telegram');
  assert.equal(activity.list().filter((a) => a.kind === 'failed').length, 3);
});

test('a chat Telegram can\'t find is not re-checked for 10 minutes, then is tried again', async () => {
  const { fwd, client, clock } = setup();
  client.alwaysUnresolvable = true;
  await fwd.handleEvent(ev(msg(1)));
  await fwd.drain();
  assert.equal(client.warmed, 1);

  clock.t += 2 * 60_000;                         // past the 60 s reload limit, inside the 10 min negative cache
  await fwd.handleEvent(ev(msg(2)));
  await fwd.drain();
  assert.equal(client.warmed, 1, 'still remembered as unresolvable');

  clock.t += 10 * 60_000;                        // negative cache expired
  await fwd.handleEvent(ev(msg(3)));
  await fwd.drain();
  assert.equal(client.warmed, 2, 'worth one more look');
  assert.equal(client.calls, 0);
});

test('after a restart the destination is resolved by warming the dialog cache first', async () => {
  const { fwd, client, forwarded } = setup();
  client.resolveFails = 1; // first getInputEntity fails: entity cache is empty after restart
  await fwd.handleEvent(ev(msg(1)));
  await fwd.drain();
  assert.equal(client.warmed, 1);
  assert.equal(forwarded.length, 1);
});

test('failures are reported with a friendly message and do not stop later messages', async () => {
  const { fwd, client, forwarded, activity, rule } = setup();
  client.failWith = () => rpc('CHAT_WRITE_FORBIDDEN');
  await fwd.handleEvent(ev(msg(1)));
  await fwd.drain();
  const failed = activity.list()[0];
  assert.equal(failed.ok, false);
  assert.equal(failed.kind, 'failed');
  assert.match(failed.error, /not allowed to post/);
  assert.equal(fwd.getStats(rule.id).failed, 1);

  client.failWith = null;
  await fwd.handleEvent(ev(msg(2)));
  await fwd.drain();
  assert.equal(forwarded.length, 1);
});

// ---- "is Telegram delivering anything at all?" --------------------------------------------

test('listening(): starts empty, then counts messages and remembers the latest chat', async () => {
  const { fwd, clock } = setup();
  assert.deepEqual(fwd.listening(), { since: clock.now(), events: 0, lastAt: null, lastChat: null, strangers: [] });

  clock.t += 1000;
  await fwd.handleEvent(ev(msg(1, { chat: { title: 'News' } })));
  const l = fwd.listening();
  assert.equal(l.events, 1);
  assert.equal(l.lastAt, clock.now());
  assert.deepEqual(l.lastChat, { id: '-100', title: 'News', routed: true });
  assert.deepEqual(l.strangers, []);
});

test('listening(): a chat that no route watches is listed, so a wrong source is visible', async () => {
  const { fwd, forwarded } = setup();
  await fwd.handleEvent(ev(msg(1, { chatId: 7136677258n, chat: { firstName: 'test', lastName: 'bot' } })));
  await fwd.handleEvent(ev(msg(2, { chatId: 7136677258n })));
  await fwd.drain();

  const l = fwd.listening();
  assert.equal(l.events, 2);
  assert.deepEqual(l.lastChat, { id: '7136677258', title: 'test bot', routed: false });
  assert.deepEqual(l.strangers.map((s) => [s.id, s.title, s.count]), [['7136677258', 'test bot', 2]], 'the name sticks even when a later update does not carry it');
  assert.equal(forwarded.length, 0, 'and nothing is forwarded from it');
});

test('listening(): "not watched" is judged against the routes as they are now', async () => {
  const { fwd, store, acc } = setup();
  await fwd.handleEvent(ev(msg(1, { chatId: 555n })));
  assert.equal(fwd.listening().strangers.length, 1);

  store.addRule({ accountId: acc.id, sources: [chat(555)], destinations: [chat(-200)] });
  assert.equal(fwd.listening().strangers.length, 0, 'once a route watches it, it is no longer a stranger');
  assert.equal(fwd.listening().lastChat.routed, true);
});

test('listening(): the echo of our own forwarded posts and duplicate deliveries are not counted', async () => {
  const { fwd, forwarded } = setup();
  await fwd.handleEvent(ev(msg(1)));
  await fwd.drain();
  assert.equal(forwarded.length, 1);
  assert.equal(fwd.listening().events, 1);

  await fwd.handleEvent(ev(msg(1))); // the same update delivered twice
  await fwd.handleEvent(ev(msg(9001, { chatId: -200n }))); // Telegram echoing back what we just posted (id 9000 + 1)
  assert.equal(fwd.listening().events, 1);
  assert.equal(fwd.listening().lastChat.id, '-100');
});

test('listening(): shows the most recent unwatched chats only, and never keeps message text', async () => {
  const { fwd } = setup();
  for (let i = 1; i <= 120; i++) await fwd.handleEvent(ev(msg(i, { chatId: BigInt(1000 + i), message: `private text ${i}` })));
  const l = fwd.listening();
  assert.equal(l.events, 120);
  assert.deepEqual(l.strangers.map((s) => s.id), ['1120', '1119', '1118', '1117', '1116']);
  assert.ok(!JSON.stringify(l).includes('private text'), 'only ids and titles are kept');
});

test('listening(): a weird chat object cannot break message handling', async () => {
  const { fwd, forwarded } = setup();
  const m = msg(1);
  Object.defineProperty(m, 'chat', { get() { throw new Error('boom'); } });
  await fwd.handleEvent(ev(m));
  await fwd.drain();
  assert.equal(forwarded.length, 1);
  assert.equal(fwd.listening().lastChat.title, 'News', 'falls back to the route\'s name');
});

test('listening(): logs once at info when messages first arrive, then only at debug', async () => {
  const lines = [];
  const log = { info: (m) => lines.push(['info', m]), debug: (m) => lines.push(['debug', m]), warn() {}, error() {} };
  const { fwd, store, acc, client, activity, governor, settings, clock } = setup();
  const fwd2 = new Forwarder({ accountId: acc.id, client, store, activity, governor, getSettings: () => settings, clock, albumWaitMs: 15, log });
  await fwd2.handleEvent(ev(msg(1, { chatId: 42n })));
  await fwd2.handleEvent(ev(msg(2, { chatId: 42n })));
  assert.deepEqual(lines.map((l) => l[0]), ['info', 'debug']);
  assert.match(lines[0][1], /first one from chat 42, no route watches it/);
  assert.ok(!lines.some(([, m]) => /hello/.test(m)), 'no message text in logs');
  void fwd;
});

test('listening(): a routed chat whose update carries no chat object is named after the route\'s source', async () => {
  const { fwd } = setup(); // source is chat(-100, 'News')
  await fwd.handleEvent(ev(msg(1))); // like a short update: no .chat on the message
  assert.deepEqual(fwd.listening().lastChat, { id: '-100', title: 'News', routed: true });
});

test('a message still waiting in the queue is not sent by the old account after its route moved away', async () => {
  const { fwd, client, store, acc, rule, forwarded } = setup();
  const other = store.upsertAccount({ userId: 2, phone: '+2', username: 'b', name: 'B', session: 's2' });
  let release;
  client.gate = new Promise((r) => (release = r)); // the first send is in flight and holds the pump

  await fwd.handleEvent(ev(msg(1)));
  await fwd.handleEvent(ev(msg(2))); // waits in the queue behind it
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(fwd.snapshot().queued, 1);

  store.updateRule(rule.id, { accountId: other.id }); // moved to the other account
  release();
  await fwd.drain();
  assert.deepEqual(forwarded.map((f) => f.messages[0].id), [1], 'only the one already on its way');
  assert.equal(fwd.snapshot().queued, 0);
  void acc;
});

test('lastHeard() says when a chat last spoke to this account, and null for a chat it never heard', async () => {
  const { fwd, clock } = setup();
  assert.equal(fwd.lastHeard('-100'), null);
  await fwd.handleEvent(ev(msg(1)));
  assert.equal(fwd.lastHeard('-100'), clock.now());
  assert.equal(fwd.lastHeard(-100), clock.now(), 'numbers work too');
  assert.equal(fwd.lastHeard('999'), null);
});

test('own-post echo: an outgoing message in a chat we just posted to is not news; later ones, and incoming ones, are', async () => {
  const { fwd, clock } = setup();
  await fwd.handleEvent(ev(msg(1)));
  await fwd.drain(); // posted to -200
  assert.equal(fwd.listening().events, 1);

  await fwd.handleEvent(ev(msg(50, { chatId: -200n, out: true }))); // our post, announced before the call returned
  assert.equal(fwd.listening().events, 1, 'ignored');
  await fwd.handleEvent(ev(msg(51, { chatId: -200n, out: false }))); // somebody else wrote there
  assert.equal(fwd.listening().events, 2, 'incoming messages always count');

  clock.t += 16_000;
  await fwd.handleEvent(ev(msg(52, { chatId: -200n, out: true }))); // long after: that is the user typing in that chat
  assert.equal(fwd.listening().events, 3);
});


// ---- Amazon links -----------------------------------------------------------------------

const NEW_LINK = 'https://www.amazon.in/dp/B0DQPPZ1T7?tag=mytag-21';
const OLD_LINK = 'https://www.amazon.in/dp/B0DQPPZ1T7?ref=sr_1_1&utm_source=telegram&th=1';
const bold = (offset, length) => ({ className: 'MessageEntityBold', offset, length });

/** A route that converts Amazon links, with a tag saved, on a client that can also post text and files. */
function amazonSetup({ tag = 'mytag-21', rule = {}, resolveLink, shorten, postToFacebook, seed } = {}) {
  const t = setup({ rule: { mode: 'forward', convertAmazon: true, ...rule }, fwdOpts: { ...(resolveLink ? { resolveLink } : {}), ...(shorten ? { shorten } : {}), ...(postToFacebook ? { postToFacebook } : {}) }, seed });
  if (tag) t.store.setAmazon({ tag });
  t.texts = [];
  t.files = [];
  t.client.sendMessage = async (peer, opts) => (t.texts.push({ peer, ...opts }), { id: 7000 + t.texts.length });
  t.client.sendFile = async (peer, opts) => (t.files.push({ peer, ...opts }), { id: 8000 + t.files.length });
  return t;
}

test('a route that converts Amazon links posts the message again with your tag, keeping its formatting', async () => {
  const t = amazonSetup();
  assert.equal(t.rule.mode, 'copy', 'a forward cannot carry a different text, so the route is a copy');
  const text = `Deal! ${OLD_LINK} only today`;
  await t.fwd.handleEvent(ev(msg(1, { message: text, entities: [bold(0, 5), bold(text.indexOf('only'), 4)] })));
  await t.fwd.drain();

  assert.equal(t.forwarded.length, 0, 'nothing is forwarded: the text changed');
  assert.equal(t.texts.length, 1);
  assert.deepEqual(t.texts[0].peer, { peer: '-200' });
  assert.equal(t.texts[0].message, `Deal! ${NEW_LINK} only today`);
  assert.deepEqual(t.texts[0].formattingEntities.map((e) => [e.offset, e.length]), [[0, 5], [`Deal! ${NEW_LINK} `.length, 4]]);
  const last = t.activity.list()[0];
  assert.equal(last.kind, 'sent');
  assert.deepEqual(last.amazon, { converted: 1, shortened: 0, problems: [] });
  assert.equal(t.fwd.getStats(t.rule.id).forwarded, 1);
});

test('a link behind words is converted without touching the words', async () => {
  const t = amazonSetup();
  const link = { className: 'MessageEntityTextUrl', offset: 4, length: 8, url: OLD_LINK };
  await t.fwd.handleEvent(ev(msg(1, { message: 'Buy right now', entities: [link] })));
  await t.fwd.drain();
  assert.equal(t.texts[0].message, 'Buy right now');
  assert.equal(t.texts[0].formattingEntities[0].url, NEW_LINK);
});

test('a photo keeps its caption formatting; the photo Telegram already has is posted again, not downloaded', async () => {
  const t = amazonSetup();
  const media = { className: 'MessageMediaPhoto', photo: { id: 1 } };
  const caption = `Phone ${OLD_LINK}`;
  await t.fwd.handleEvent(ev(msg(1, { message: caption, media, entities: [bold(0, 5)] })));
  await t.fwd.drain();
  assert.equal(t.forwarded.length, 0);
  assert.equal(t.files.length, 1);
  assert.equal(t.files[0].file, media, 'the very same media: it is not downloaded and uploaded again');
  assert.equal(t.files[0].caption, `Phone ${NEW_LINK}`);
  assert.deepEqual(t.files[0].formattingEntities.map((e) => [e.offset, e.length]), [[0, 5]]);
});

test('an album stays an album, with every caption converted', async () => {
  const t = amazonSetup();
  const photo = (id) => ({ className: 'MessageMediaPhoto', photo: { id } });
  await t.fwd.handleEvent(ev(msg(1, { message: `One ${OLD_LINK}`, media: photo(1), groupedId: 55n })));
  await t.fwd.handleEvent(ev(msg(2, { message: 'Two', media: photo(2), groupedId: 55n })));
  await t.fwd.drain();
  assert.equal(t.files.length, 1);
  assert.equal(t.files[0].file.length, 2);
  const parse = t.files[0].parseMode.parse;
  assert.equal(parse(t.files[0].caption[0])[0], `One ${NEW_LINK}`);
  assert.equal(parse(t.files[0].caption[1])[0], 'Two');
});

test('a message with no Amazon link is forwarded exactly as before, with the route\'s mode', async () => {
  const t = amazonSetup();
  await t.fwd.handleEvent(ev(msg(1, { message: 'Just news, https://example.com/page' })));
  await t.fwd.drain();
  assert.equal(t.texts.length, 0);
  assert.equal(t.forwarded.length, 1);
  assert.equal(t.forwarded[0].dropAuthor, true);
  assert.deepEqual(t.activity.list()[0].amazon, { converted: 0, shortened: 0, problems: [] });
});

test('a route that does not convert leaves Amazon links alone', async () => {
  const t = amazonSetup({ rule: { convertAmazon: false } });
  await t.fwd.handleEvent(ev(msg(1, { message: `Look ${OLD_LINK}` })));
  await t.fwd.drain();
  assert.equal(t.texts.length, 0);
  assert.equal(t.forwarded.length, 1);
  assert.equal(t.activity.list()[0].amazon, undefined);
});

test('with no tag the message still goes out as it was, and the activity says why the link was not converted', async () => {
  const t = amazonSetup({ tag: '' });
  await t.fwd.handleEvent(ev(msg(1, { message: `Look ${OLD_LINK}` })));
  await t.fwd.drain();
  assert.equal(t.texts.length, 0);
  assert.equal(t.forwarded.length, 1, 'the message is not held back');
  const a = t.activity.list()[0];
  assert.equal(a.kind, 'sent');
  assert.equal(a.amazon.converted, 0);
  assert.match(a.amazon.problems[0].note, /no tag for amazon\.in/);
});

test('a short link that cannot be opened is reported, and the links that can be converted still are', async () => {
  const t = amazonSetup({ resolveLink: async () => { throw new Error('boom'); } });
  await t.fwd.handleEvent(ev(msg(1, { message: `${OLD_LINK} and https://amzn.to/gone` })));
  await t.fwd.drain();
  assert.equal(t.texts[0].message, `${NEW_LINK} and https://amzn.to/gone`);
  assert.deepEqual(t.activity.list()[0].amazon.problems.map((p) => p.note), ["Couldn't open this short link."]);
});

test('short links are opened once even when the message goes to several chats', async () => {
  const opened = [];
  const t = amazonSetup({ rule: { destinations: [chat(-200, 'One'), chat(-300, 'Two')] }, resolveLink: async (href) => (opened.push(href), 'https://www.amazon.in/dp/B0DQPPZ1T7?psc=1') });
  await t.fwd.handleEvent(ev(msg(1, { message: 'https://amzn.to/4Adtkbf' })));
  await t.fwd.drain();
  assert.deepEqual(t.texts.map((x) => [x.peer.peer, x.message]), [['-200', NEW_LINK], ['-300', NEW_LINK]]);
  assert.equal(opened.length, 1);
});

test('what cannot be posted again (a poll) is forwarded as it is, with a note, instead of failing', async () => {
  const t = amazonSetup();
  await t.fwd.handleEvent(ev(msg(1, { message: `Vote ${OLD_LINK}`, media: { className: 'MessageMediaPoll' } })));
  await t.fwd.drain();
  assert.equal(t.forwarded.length, 1);
  assert.equal(t.activity.list()[0].kind, 'sent');
  assert.match(t.activity.list()[0].amazon.problems.at(-1).note, /can't be converted/);
});

test('switching the conversion off takes effect for messages that are already waiting', async () => {
  const t = amazonSetup();
  let release;
  t.client.gate = new Promise((r) => (release = r));
  await t.fwd.handleEvent(ev(msg(1, { message: 'first' })));       // in flight, blocked on the gate
  await t.fwd.handleEvent(ev(msg(2, { message: `Look ${OLD_LINK}` }))); // waiting in the queue
  t.store.updateRule(t.rule.id, { convertAmazon: false, mode: 'forward' });
  release();
  await t.fwd.drain();
  assert.equal(t.texts.length, 0);
  assert.deepEqual(t.forwarded.map((f) => f.messages[0].id), [1, 2]);
});


// ---- live feed ----------------------------------------------------------------------------

test('a message that is queued is announced, then reported when it is sent, and the announcement carries no text', async () => {
  const { fwd, activity, rule } = setup({ rule: { destinations: [chat(-200, 'Archive'), chat(-300, 'Backup')] } });
  const seen = [];
  activity.subscribe((e) => seen.push(e));
  await fwd.handleEvent(ev(msg(1, { message: 'a secret message' })));
  await fwd.handleEvent(ev(msg(2, { chatId: -999n, message: 'a chat no route reads' })));
  await fwd.drain();
  assert.deepEqual(seen.map((e) => e.type), ['arrived', 'arrived', 'activity', 'activity'], 'both destinations are announced when queued, before anything is sent');
  assert.deepEqual(seen.filter((e) => e.type === 'arrived').map((e) => e.destination), ['Archive', 'Backup']);
  assert.equal(seen[0].ruleId, rule.id);
  assert.ok(!JSON.stringify(seen.filter((e) => e.type === 'arrived')).includes('secret'), 'no message text');
  assert.deepEqual(seen.filter((e) => e.type === 'activity').map((e) => [e.entry.kind, e.entry.ruleId]), [['sent', rule.id], ['sent', rule.id]]);
});

test('a message that is filtered out is not announced', async () => {
  const { fwd, activity } = setup({ rule: { filters: { include: 'btc' } } });
  const seen = [];
  activity.subscribe((e) => seen.push(e));
  await fwd.handleEvent(ev(msg(1, { message: 'eth news' })));
  await fwd.drain();
  assert.deepEqual(seen, []);
});


// ---- tagged link or short link -------------------------------------------------------------

const SHORT = 'https://amzn.to/4Adtkbf';

test('a route set to send short links posts the short link, made from the tagged link, and says so in the activity', async () => {
  const asked = [];
  const t = amazonSetup({ rule: { linkStyle: 'short' }, shorten: async (url) => (asked.push(url), SHORT) });
  const text = `Deal! ${OLD_LINK} only today`;
  await t.fwd.handleEvent(ev(msg(1, { message: text, entities: [bold(text.indexOf('only'), 4)] })));
  await t.fwd.drain();
  assert.deepEqual(asked, [NEW_LINK], 'Amazon is asked about the link with your tag on it');
  assert.equal(t.texts[0].message, `Deal! ${SHORT} only today`);
  assert.equal(t.texts[0].message.slice(t.texts[0].formattingEntities[0].offset, t.texts[0].formattingEntities[0].offset + 4), 'only', 'the shorter link moved the formatting along');
  assert.deepEqual(t.activity.list()[0].amazon, { converted: 1, shortened: 1, problems: [] });
});

test('a route set to send the tagged link never asks Amazon for a short link', async () => {
  const asked = [];
  const t = amazonSetup({ shorten: async (url) => (asked.push(url), SHORT) });
  await t.fwd.handleEvent(ev(msg(1, { message: OLD_LINK })));
  await t.fwd.drain();
  assert.equal(t.texts[0].message, NEW_LINK);
  assert.deepEqual(asked, []);
});

test('a product shared again is not shortened again: Amazon is asked once', async () => {
  let asked = 0;
  const t = amazonSetup({ rule: { linkStyle: 'short' }, shorten: async () => (asked++, SHORT) });
  await t.fwd.handleEvent(ev(msg(1, { message: `first ${OLD_LINK}` })));
  await t.fwd.handleEvent(ev(msg(2, { message: `second https://www.amazon.in/dp/B0DQPPZ1T7?ref=other` })));
  await t.fwd.drain();
  assert.deepEqual(t.texts.map((x) => x.message), [`first ${SHORT}`, `second ${SHORT}`]);
  assert.equal(asked, 1);
});

test('when the short link cannot be made the message still goes out with the tagged link, and the activity says why', async () => {
  const t = amazonSetup({ rule: { linkStyle: 'short' }, shorten: async () => { throw new Error('Connect Amazon first (the Amazon links page, side panel) to get short links.'); } });
  await t.fwd.handleEvent(ev(msg(1, { message: `Look ${OLD_LINK}` })));
  await t.fwd.drain();
  assert.equal(t.texts[0].message, `Look ${NEW_LINK}`);
  const a = t.activity.list()[0];
  assert.equal(a.kind, 'sent');
  assert.deepEqual([a.amazon.converted, a.amazon.shortened], [1, 0]);
  assert.match(a.amazon.problems[0].note, /Connect Amazon first.*The tagged link was used instead\./);
});

test('a failed short link is tried again for the next message, not remembered as a failure', async () => {
  let n = 0;
  const t = amazonSetup({ rule: { linkStyle: 'short' }, shorten: async () => { if (++n === 1) throw new Error('Amazon asked to sign in again'); return SHORT; } });
  await t.fwd.handleEvent(ev(msg(1, { message: OLD_LINK })));
  await t.fwd.handleEvent(ev(msg(2, { message: OLD_LINK })));
  await t.fwd.drain();
  assert.deepEqual(t.texts.map((x) => x.message), [NEW_LINK, SHORT]);
});

test('with no way to make short links the tagged link is sent, with a note', async () => {
  const t = amazonSetup({ rule: { linkStyle: 'short' } });
  await t.fwd.handleEvent(ev(msg(1, { message: OLD_LINK })));
  await t.fwd.drain();
  assert.equal(t.texts[0].message, NEW_LINK);
  assert.match(t.activity.list()[0].amazon.problems[0].note, /Short links are not available here\. The tagged link was used instead\./);
});

test('two routes can send the same message on in different styles: each chat gets its own', async () => {
  const t = amazonSetup({ rule: { linkStyle: 'tag' }, shorten: async () => SHORT });
  t.store.addRule({ accountId: t.acc.id, sources: [chat(-100, 'News')], destinations: [chat(-300, 'Short chat')], mode: 'copy', convertAmazon: true, linkStyle: 'short' });
  await t.fwd.handleEvent(ev(msg(1, { message: OLD_LINK })));
  await t.fwd.drain();
  const by = Object.fromEntries(t.texts.map((x) => [x.peer.peer, x.message]));
  assert.deepEqual(by, { '-200': NEW_LINK, '-300': SHORT });
});

test('changing the style while a message is waiting applies to that message', async () => {
  const t = amazonSetup({ shorten: async () => SHORT });
  let release;
  t.client.gate = new Promise((r) => (release = r));
  await t.fwd.handleEvent(ev(msg(1, { message: 'first' })));            // in flight, blocked on the gate
  await t.fwd.handleEvent(ev(msg(2, { message: OLD_LINK })));            // waiting in the queue
  t.store.updateRule(t.rule.id, { linkStyle: 'short' });
  release();
  await t.fwd.drain();
  assert.equal(t.texts.at(-1).message, SHORT);
});

// ---- posting to Facebook ----------------------------------------------------------------

const FB_POSTS = [];
const fbPoster = (text, link, options) => (FB_POSTS.push({ text, link, options }), Promise.resolve({ id: `fb${FB_POSTS.length}` }));

const FB_ID = 'fb-account-1';
const fbSeed = (store, id = FB_ID) => store.setFacebookAccount(id, { cookies: [{ name: 'c_user', value: '42' }], userId: '42' });

function fbSetup({ rule = {}, postToFacebook = fbPoster, accounts = [FB_ID] } = {}) {
  return setup({ rule: { mode: 'forward', facebookAccount: FB_ID, ...rule }, fwdOpts: { postToFacebook }, seed: (store) => accounts.forEach((id) => fbSeed(store, id)) });
}

test('a route set to also post to Facebook posts the message after it is forwarded', async () => {
  FB_POSTS.length = 0;
  const t = fbSetup();
  await t.fwd.handleEvent(ev(msg(1, { message: 'Deal of the day' })));
  await t.fwd.drain();
  assert.equal(t.forwarded.length, 1, 'the message still went to Telegram');
  assert.equal(FB_POSTS.length, 1);
  assert.equal(FB_POSTS[0].text, 'Deal of the day');
  assert.equal(FB_POSTS[0].options?.accountId, FB_ID, 'through the account the route names');
  const a = t.activity.list()[0];
  assert.equal(a.kind, 'sent');
  assert.deepEqual(a.facebook, { posted: 1, id: 'fb1', problems: [] });
});

test('an option Facebook did not honour is reported on a post that went out', async () => {
  FB_POSTS.length = 0;
  const t = fbSetup({ postToFacebook: async () => ({ id: 'fb9', applied: { privacy: false, aiLabel: null } }) });
  await t.fwd.handleEvent(ev(msg(1, { message: 'Deal' })));
  await t.fwd.drain();
  const a = t.activity.list()[0];
  assert.equal(a.facebook.posted, 1, 'the post still counts as posted');
  assert.equal(a.facebook.problems.length, 1);
  assert.match(a.facebook.problems[0].note, /audience/, 'and says the audience did not take');
});

test('a message posted to several chats goes to Facebook once', async () => {
  FB_POSTS.length = 0;
  const t = fbSetup({ rule: { destinations: [chat(-200, 'One'), chat(-300, 'Two')] } });
  await t.fwd.handleEvent(ev(msg(1, { message: 'Deal' })));
  await t.fwd.drain();
  assert.equal(t.forwarded.length, 2, 'Telegram got it twice');
  assert.equal(FB_POSTS.length, 1, 'Facebook only once');
});

test('two routes naming different Facebook accounts each post the message once', async () => {
  FB_POSTS.length = 0;
  const t = fbSetup({ accounts: [FB_ID, 'fb-account-2'] });
  const acc = t.store.listAccounts()[0];
  // a different destination chat: one message into the same chat is sent once, whichever rules match
  t.store.addRule({ accountId: acc.id, sources: [chat(-100, 'News')], destinations: [chat(-300, 'Other archive')], mode: 'forward', facebookAccount: 'fb-account-2' });
  await t.fwd.handleEvent(ev(msg(1, { message: 'Deal' })));
  await t.fwd.drain();
  assert.equal(t.forwarded.length, 2, 'both chats got it');
  assert.equal(FB_POSTS.length, 2, 'once per account — the dedup is per account, not per message');
  assert.deepEqual(FB_POSTS.map((p) => p.options?.accountId).sort(), ['fb-account-1', 'fb-account-2']);
});

test('a Facebook failure does not lose the Telegram send, and is reported', async () => {
  const t = fbSetup({ postToFacebook: async () => { throw Object.assign(new Error('Facebook is down.'), { status: 502 }); } });
  await t.fwd.handleEvent(ev(msg(1, { message: 'Deal' })));
  await t.fwd.drain();
  assert.equal(t.forwarded.length, 1);
  const a = t.activity.list()[0];
  assert.equal(a.kind, 'sent');
  assert.equal(a.facebook.posted, 0);
  assert.match(a.facebook.problems[0].note, /Facebook is down/);
});

test('a message with no text is not posted to Facebook', async () => {
  FB_POSTS.length = 0;
  const t = fbSetup();
  await t.fwd.handleEvent(ev(msg(1, { message: '' })));
  await t.fwd.drain();
  assert.equal(FB_POSTS.length, 0);
  const a = t.activity.list()[0];
  assert.equal(a.facebook.posted, 0);
  assert.match(a.facebook.problems[0].note, /no text/);
});

test('a route that does not post to Facebook never calls it', async () => {
  FB_POSTS.length = 0;
  const t = setup({ rule: { mode: 'forward' }, fwdOpts: { postToFacebook: fbPoster } });
  await t.fwd.handleEvent(ev(msg(1, { message: 'Deal' })));
  await t.fwd.drain();
  assert.equal(FB_POSTS.length, 0);
  assert.equal(t.activity.list()[0].facebook, undefined);
});

test('a route that converts Amazon links posts the converted link to Facebook', async () => {
  FB_POSTS.length = 0;
  const t = amazonSetup({ rule: { facebookAccount: FB_ID }, postToFacebook: fbPoster, seed: fbSeed });
  await t.fwd.handleEvent(ev(msg(1, { message: `Deal ${OLD_LINK}` })));
  await t.fwd.drain();
  assert.equal(FB_POSTS.length, 1);
  assert.equal(FB_POSTS[0].text, `Deal ${NEW_LINK}`, 'Facebook gets the affiliate link, not the original');
});
