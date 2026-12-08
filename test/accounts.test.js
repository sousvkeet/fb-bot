import assert from 'node:assert/strict';
import { test } from 'node:test';
import { errors } from 'telegram';
import { Activity } from '../src/activity.js';
import fs from 'node:fs';
import { AccountManager, defaultClientFactory, normalizePhone } from '../src/accounts.js';
import { HttpError } from '../src/errors.js';
import { ValidationError } from '../src/rules.js';
import { FakeClient, makeConfig, makeStack, makeStore, makeTwoAccountStack, quiet, waitFor } from './helpers.js';

const status = (manager, id) => manager.getAttempt(id).status;
const until = (manager, id, s) => waitFor(() => status(manager, id) === s);
const lastClient = () => FakeClient.created.at(-1);

test('normalizePhone accepts common formats and rejects junk', () => {
  assert.equal(normalizePhone('+1 (415) 555-0123'), '+14155550123');
  assert.equal(normalizePhone('919876543210'), '+919876543210');
  assert.throws(() => normalizePhone('hello'), ValidationError);
  assert.throws(() => normalizePhone('123'), ValidationError);
});

test('phone login: wrong code is retried, right code saves an encrypted account that comes online', async () => {
  const { manager, store } = makeStack();
  const { id } = manager.beginPhone('+1 415 555 0123');
  await until(manager, id, 'awaiting_code');
  assert.equal(manager.getAttempt(id).codeViaApp, true);
  assert.equal(manager.getAttempt(id).phone, '+14155550123');

  manager.submit(id, 'code', '00000');
  await waitFor(() => manager.getAttempt(id).status === 'awaiting_code' && manager.getAttempt(id).error);
  assert.match(manager.getAttempt(id).error, /code is wrong/);

  manager.submit(id, 'code', '1 2-3 4 5'); // spaces/dashes tolerated
  await until(manager, id, 'success');

  const accounts = manager.listAccounts();
  assert.equal(accounts.length, 1);
  assert.equal(accounts[0].username, 'alice');
  assert.equal(accounts[0].status.state, 'online');
  assert.equal('session' in accounts[0], false);
  assert.equal(store.getSession(accounts[0].id), 'SESSION-1001');
  assert.equal(lastClient().handlers.length, 1, 'forwarder attached to the freshly logged-in client');
});

test('phone login: invalid number and unregistered number fail with clear messages', async () => {
  const { manager } = makeStack();
  const a = manager.beginPhone('+10000000000');
  await until(manager, a.id, 'error');
  assert.match(manager.getAttempt(a.id).error, /not valid/);
  assert.ok(lastClient().destroyed, 'client cleaned up after failure');

  const b = manager.beginPhone('+19999999999');
  await until(manager, b.id, 'error');
  assert.match(manager.getAttempt(b.id).error, /not registered on Telegram/);
  assert.equal(manager.listAccounts().length, 0, 'never auto-creates accounts');
});

test('QR login: QR is exposed as a PNG data URL, refreshes with the token, then succeeds on scan', async () => {
  const { manager } = makeStack({ factoryOpts: { qrRefresh: true } });
  const { id } = manager.beginQr();
  await until(manager, id, 'qr');
  await waitFor(() => lastClient().scan);
  const qr = manager.getAttempt(id).qr;
  assert.match(qr, /^data:image\/png;base64,/);

  lastClient().scan();
  await until(manager, id, 'success');
  assert.equal(manager.getAttempt(id).qr, null, 'QR is dropped once used');
  assert.equal(manager.listAccounts()[0].status.state, 'online');
});

test('QR login with two-step verification asks for the password, retries on a wrong one', async () => {
  const { manager } = makeStack({ factoryOpts: { twoFactor: true } });
  const { id } = manager.beginQr();
  await waitFor(() => lastClient()?.scan);
  lastClient().scan();
  await until(manager, id, 'awaiting_password');
  assert.equal(manager.getAttempt(id).passwordHint, 'my hint');

  manager.submit(id, 'password', 'nope');
  await waitFor(() => manager.getAttempt(id).status === 'awaiting_password' && manager.getAttempt(id).error);
  assert.match(manager.getAttempt(id).error, /Wrong two-step/);

  manager.submit(id, 'password', 'secret');
  await until(manager, id, 'success');
});

test('submit validates the step and the input', async () => {
  const { manager } = makeStack();
  const { id } = manager.beginPhone('+14155550123');
  await until(manager, id, 'awaiting_code');
  assert.throws(() => manager.submit(id, 'password', 'x'), (e) => e instanceof HttpError && e.status === 409);
  assert.throws(() => manager.submit(id, 'code', 'abc'), ValidationError);
  assert.throws(() => manager.getAttempt('missing'), (e) => e instanceof HttpError && e.status === 404);
  manager.cancel(id);
});

test('cancel tears down the attempt and its client', async () => {
  const { manager } = makeStack();
  const { id } = manager.beginPhone('+14155550123');
  await until(manager, id, 'awaiting_code');
  const client = lastClient();
  manager.cancel(id);
  assert.throws(() => manager.getAttempt(id), HttpError);
  await waitFor(() => client.destroyed);
  assert.equal(manager.listAccounts().length, 0);
});

test('attempts expire on their own', async () => {
  const { manager } = makeStack({ managerOpts: { phoneTtlMs: 40 } });
  const { id } = manager.beginPhone('+14155550123');
  await until(manager, id, 'awaiting_code');
  await until(manager, id, 'expired');
  assert.match(manager.getAttempt(id).error, /expired/);
});

test('refuses to start a login when the server has no API credentials', () => {
  const { manager } = makeStack({ env: { TELEGRAM_API_ID: '', TELEGRAM_API_HASH: '' } });
  assert.throws(() => manager.beginQr(), (e) => e instanceof HttpError && e.status === 503 && /TELEGRAM_API_ID/.test(e.message));
});

test('logging in twice as the same Telegram user keeps one account', async () => {
  const { manager, store } = makeStack();
  for (let i = 0; i < 2; i++) {
    const { id } = manager.beginPhone('+14155550123');
    await until(manager, id, 'awaiting_code');
    manager.submit(id, 'code', '12345');
    await until(manager, id, 'success');
  }
  assert.equal(store.listAccounts().length, 1);
});

test('multiple different accounts can be connected at once', async () => {
  const stack = makeStack();
  const { manager } = stack;
  // two logins with different user ids
  for (const userId of [1001, 2002]) {
    stack.manager.clientFactory = (s) => new FakeClient(s, { userId });
    const { id } = manager.beginPhone('+14155550123');
    await until(manager, id, 'awaiting_code');
    manager.submit(id, 'code', '12345');
    await until(manager, id, 'success');
  }
  const list = manager.listAccounts();
  assert.equal(list.length, 2);
  assert.ok(list.every((a) => a.status.state === 'online'));
});

test('saved accounts are restored on startup; dead sessions are flagged as logged out', async () => {
  const { manager, store } = makeStack();
  const good = store.upsertAccount({ userId: 1, phone: '+1', username: 'good', name: 'Good', session: 'SESSION-1001' });
  const dead = store.upsertAccount({ userId: 2, phone: '+2', username: 'dead', name: 'Dead', session: 'REVOKED' });
  const paused = store.upsertAccount({ userId: 3, phone: '+3', username: 'p', name: 'P', session: 'SESSION-3' });
  store.updateAccount(paused.id, { enabled: false });

  await manager.startAll();
  const byId = Object.fromEntries(manager.listAccounts().map((a) => [a.id, a]));
  assert.equal(byId[good.id].status.state, 'online');
  assert.equal(byId[dead.id].status.state, 'logged_out');
  assert.equal(store.getAccount(dead.id).loggedOut, true);
  assert.equal(byId[paused.id].status.state, 'disabled');
  await manager.stopAll();
});

test('removing an account logs the Telegram session out and deletes its rules', async () => {
  const { manager, store } = makeStack();
  const acc = store.upsertAccount({ userId: 1, phone: '+1', username: 'a', name: 'A', session: 'SESSION-1001' });
  store.addRule({ accountId: acc.id, sources: [{ id: '1', title: 's' }], destinations: [{ id: '2', title: 'd' }] });
  await manager.startAccount(acc.id);
  const client = lastClient();

  assert.equal(await manager.removeAccount(acc.id), true);
  assert.ok(client.calls.includes('auth.LogOut'), 'session revoked on Telegram');
  assert.equal(store.listAccounts().length, 0);
  assert.equal(store.listRules().length, 0);
});

// ---- anti-ban wiring -------------------------------------------------------------------------

test('the real client factory never lets GramJS sleep through a flood wait silently', () => {
  const client = defaultClientFactory(makeConfig())('');
  assert.equal(client._floodSleepThreshold, 0, 'every flood must reach the Governor');
});

test('accounts carry a live anti-ban snapshot (usage, limits, queue)', async () => {
  const { manager, store } = makeStack();
  const acc = store.upsertAccount({ userId: 1, phone: '+1', username: 'a', name: 'A', session: 'SESSION-1001' });
  await manager.startAccount(acc.id);
  const { antiban } = manager.listAccounts()[0];
  assert.equal(antiban.sentDay, 0);
  assert.equal(antiban.queued, 0);
  assert.equal(antiban.cooldownUntil, 0);
  assert.equal(antiban.dayCap, 50, 'brand-new session is in warm-up (safe preset starts at 50/day)');
  assert.equal(antiban.warmup.day, 1);
  await manager.stopAll();
});

test('on startup many accounts are connected staggered, not all in the same instant', async () => {
  const { manager, store } = makeStack({ managerOpts: { startStaggerMs: [80, 80] } });
  const connectedAt = [];
  manager.clientFactory = (session) => {
    const c = new FakeClient(session);
    const connect = c.connect.bind(c);
    c.connect = async () => { connectedAt.push(Date.now()); return connect(); };
    return c;
  };
  for (let i = 1; i <= 3; i++) store.upsertAccount({ userId: i, phone: `+${i}`, username: `u${i}`, name: `U${i}`, session: `SESSION-${i}` });
  await manager.startAll();
  assert.equal(connectedAt.length, 3);
  assert.ok(connectedAt[1] - connectedAt[0] >= 70, 'second account waits');
  assert.ok(connectedAt[2] - connectedAt[0] >= 150, 'third waits longer');
  await manager.stopAll();
});

test('a flood wait pauses the account, is saved immediately, and is still in force after a restart', async () => {
  class FloodyClient extends FakeClient {
    async getInputEntity(id) { return { peer: id }; }
    async forwardMessages() { throw new errors.FloodWaitError({ capture: 30 }); }
  }
  const stack = makeStack();
  const { manager, store } = stack;
  manager.clientFactory = (session) => new FloodyClient(session);
  const acc = store.upsertAccount({ userId: 1, phone: '+1', username: 'a', name: 'A', session: 'SESSION-1001' });
  store.addRule({ accountId: acc.id, sources: [{ id: '-100', title: 'S' }], destinations: [{ id: '-200', title: 'D' }] });
  try {
    await manager.startAccount(acc.id);

    const client = FakeClient.created.at(-1);
    await client.handlers[0].cb({ message: { id: 1, chatId: -100n, message: 'hi', media: null, groupedId: null } });
    await waitFor(() => manager.antibanStatus(acc.id).cooldownUntil > 0);

    const status = manager.antibanStatus(acc.id);
    assert.match(status.cooldownReason, /flood wait/i);
    assert.ok(status.cooldownUntil - Date.now() > 30_000, 'longer than the 30 s Telegram asked for');
    assert.equal(status.slowFactor, 2);
    assert.ok(store.getAntibanState(acc.id).cooldownUntil > 0, 'written to disk immediately, not on a timer');

    await manager.stopAll();

    // a fresh process on the same data must remember
    const manager2 = new AccountManager({ config: stack.config, store, activity: new Activity(), clientFactory: (s) => new FakeClient(s), log: quiet, startStaggerMs: [0, 0] });
    assert.ok(manager2.antibanStatus(acc.id).cooldownUntil > Date.now());
    assert.equal(manager2.antibanStatus(acc.id).slowFactor, 2);
  } finally {
    await manager.stopAll(); // a failed assertion must never leave a sleeping pump holding the process open
  }
});

test('the chat list is cached and a forced refresh is limited, so the UI cannot hammer getDialogs', async () => {
  const { manager, store } = makeStack();
  let calls = 0;
  manager.clientFactory = (session) => {
    const c = new FakeClient(session);
    c.getDialogs = async () => { calls++; return []; };
    return c;
  };
  const acc = store.upsertAccount({ userId: 1, phone: '+1', username: 'a', name: 'A', session: 'SESSION-1001' });
  await manager.startAccount(acc.id);
  await waitFor(() => calls >= 1); // warm-up on connect
  const base = calls;

  await manager.dialogs(acc.id);
  await manager.dialogs(acc.id);
  await manager.dialogs(acc.id, { refresh: true });
  await manager.dialogs(acc.id, { refresh: true });
  assert.equal(calls, base + 1, 'one real call, everything else served from cache');
  await manager.stopAll();
});

test('a flood while loading the chat list is reported as 429 and counts as a strike', async () => {
  const { manager, store } = makeStack();
  const acc = store.upsertAccount({ userId: 1, phone: '+1', username: 'a', name: 'A', session: 'SESSION-1001' });
  let flood = false;
  manager.clientFactory = (session) => {
    const c = new FakeClient(session);
    c.getDialogs = async () => { if (flood) throw new errors.FloodWaitError({ capture: 20 }); return []; };
    return c;
  };
  await manager.startAccount(acc.id);
  flood = true;
  await assert.rejects(manager.dialogs(acc.id, { refresh: true }), (e) => e instanceof HttpError && e.status === 429 && /20s/.test(e.message));
  assert.ok(manager.antibanStatus(acc.id).cooldownUntil > 0);
  await manager.stopAll();
});

test('logging in again restarts the warm-up ramp on an account that is already running', async () => {
  const DAY = 24 * 3600 * 1000;
  // pretend the existing session is 10 days old (established), so there is no warm-up yet
  const { manager } = makeStack({ managerOpts: { governorOpts: { sessionStartedAt: Date.now() - 10 * DAY } } });
  const login = async () => {
    const { id } = manager.beginPhone('+14155550123');
    await until(manager, id, 'awaiting_code');
    manager.submit(id, 'code', '12345');
    await until(manager, id, 'success');
    return manager.getAttempt(id).accountId;
  };
  const accountId = await login();
  assert.equal(manager.antibanStatus(accountId).warmup, null, 'established session: full limits');

  await login(); // same Telegram user, new session
  assert.equal(manager.antibanStatus(accountId).warmup?.day, 1, 'a fresh session is treated as new again');
  await manager.stopAll();
});

test('data written before the anti-ban feature existed still loads, and old accounts are not put through warm-up', async () => {
  const config = makeConfig();
  const store = makeStore(config);
  const acc = store.upsertAccount({ userId: 5, phone: '+1', username: 'old', name: 'Old', session: 'SESSION-5' });

  // rewrite the file the way an older version would have: no settings block, no sessionStartedAt
  const raw = JSON.parse(fs.readFileSync(config.storeFile, 'utf8'));
  delete raw.settings;
  delete raw.accounts[0].sessionStartedAt;
  raw.accounts[0].createdAt = Date.now() - 30 * 24 * 3600 * 1000;
  fs.writeFileSync(config.storeFile, JSON.stringify(raw));

  const legacy = makeStore(config);
  assert.equal(legacy.getAntiban().preset, 'safe', 'gets the safe defaults');
  const manager = new AccountManager({ config, store: legacy, activity: new Activity(), clientFactory: (s) => new FakeClient(s), log: quiet, startStaggerMs: [0, 0] });
  await manager.startAccount(acc.id);
  const status = manager.antibanStatus(acc.id);
  assert.equal(status.warmup, null, 'a 30-day-old account is established');
  assert.equal(status.dayCap, 1000);
  assert.equal(manager.listAccounts()[0].status.state, 'online');
  await manager.stopAll();
});

test('listAccounts reports what Telegram has delivered to each running account (and null when it is not running)', async () => {
  const { manager, store } = makeStack();
  const { id } = manager.beginPhone('+1 415 555 0123');
  await until(manager, id, 'awaiting_code');
  manager.submit(id, 'code', '12345');
  await until(manager, id, 'success');

  const [acc] = manager.listAccounts();
  assert.equal(acc.listening.events, 0, 'online, but nothing has arrived yet');
  assert.equal(acc.listening.lastChat, null);

  store.addRule({ accountId: acc.id, sources: [{ id: '7136677258', title: 'testbot' }], destinations: [{ id: '8204685054', title: 'AFFILIATE BOT' }] });
  const handler = lastClient().handlers[0].cb;
  await handler({ message: { id: 5, chatId: 7136677258n, message: 'hi', media: null, groupedId: null, chat: { title: 'testbot' } } });
  await handler({ message: { id: 6, chatId: 999n, message: 'other', media: null, groupedId: null } });

  const l = manager.listAccounts()[0].listening;
  assert.equal(l.events, 2);
  assert.deepEqual(l.lastChat, { id: '999', title: null, routed: false });
  assert.deepEqual(l.strangers.map((s) => s.id), ['999']);

  await manager.stopAccount(acc.id);
  assert.equal(manager.listAccounts()[0].listening, null, 'a stopped account is not listening');
});

// ---- a route whose source talks to the *other* account -----------------------------------------------

const BOT = { id: '7136677258', title: 'testbot' };
const AFFILIATE = { id: '8204685054', title: 'AFFILIATE BOT' };
const botRule = (t, accountId, extra = {}) => t.store.addRule({ accountId, sources: [BOT], destinations: [AFFILIATE], mode: 'copy', ...extra });

test('ruleHint: points at the account that really receives the source chat', async () => {
  const t = await makeTwoAccountStack();
  const rule = botRule(t, t.A.id);
  assert.equal(t.manager.ruleHint(rule), null, 'nothing has arrived anywhere yet: no accusation');

  await t.hear('B', BOT.id);
  assert.deepEqual(t.manager.ruleHint(rule), { kind: 'other_account', accountId: t.B.id, label: t.B.label, chat: BOT });

  await t.hear('A', BOT.id);
  assert.equal(t.manager.ruleHint(rule), null, 'once its own account hears from the source, the hint goes away');
});

test('ruleHint: stays quiet for switched-off routes, stopped accounts and unrelated chats', async () => {
  const t = await makeTwoAccountStack();
  const off = botRule(t, t.A.id, { enabled: false });
  await t.hear('B', BOT.id);
  assert.equal(t.manager.ruleHint(off), null, 'a route that is off needs no advice');

  const on = botRule(t, t.A.id);
  await t.hear('B', '12345'); // some other chat on B
  assert.equal(t.manager.ruleHint({ ...on, sources: [{ id: '777', title: 'x' }] }), null);

  await t.manager.stopAccount(t.A.id);
  assert.equal(t.manager.ruleHint(on), null, 'a stopped account already shows why it is not receiving');
});

test('ruleHint: ignores messages the route\'s own account was not yet listening for', async () => {
  const t = await makeTwoAccountStack();
  const rule = botRule(t, t.A.id);
  await t.hear('B', BOT.id);
  await new Promise((r) => setTimeout(r, 5)); // distinct milliseconds: the clock is the thing under test
  await t.manager.reconnect(t.A.id); // A starts listening only now, after B already heard it
  assert.equal(t.manager.ruleHint(rule), null, 'A may simply have missed it while it was offline');
});

test('moveRule: moves a route once the other account can see all of its chats, and it forwards from there', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [BOT, AFFILIATE] } });
  const rule = botRule(t, t.A.id);

  await t.hear('B', BOT.id, 'before the move'); // B has no route yet: nothing is sent
  assert.equal(t.sent.B.length, 0);
  const moved = await t.manager.moveRule(rule.id, t.B.id);
  assert.equal(moved.accountId, t.B.id);
  assert.equal(t.store.getRule(rule.id).accountId, t.B.id);

  await t.hear('B', BOT.id, 'after the move');
  await waitFor(() => t.sent.B.length === 1);
  assert.deepEqual(t.sent.B[0].to, AFFILIATE.id);

  await t.hear('A', BOT.id, 'A still hears the bot too'); // the route is no longer A's
  await new Promise((r) => setTimeout(r, 60));
  assert.equal(t.sent.A.length, 0, 'the old account no longer sends for it');
  assert.equal(t.manager.ruleHint(t.store.getRule(rule.id)), null);
});

test('moveRule: refuses, and changes nothing, when the other account cannot see a chat (a bot it never started)', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [BOT] } }); // B has testbot but not AFFILIATE BOT
  const rule = botRule(t, t.A.id);
  await assert.rejects(
    () => t.manager.moveRule(rule.id, t.B.id),
    (err) => err instanceof ValidationError && /Coders can't see AFFILIATE BOT/.test(err.message) && /press Start/.test(err.message),
  );
  assert.equal(t.store.getRule(rule.id).accountId, t.A.id);
});

test('moveRule: rejects unknown routes and accounts, treats "same account" as a no-op, and needs the target online', async () => {
  const t = await makeTwoAccountStack({ dialogs: { B: [BOT, AFFILIATE] } });
  const rule = botRule(t, t.A.id);
  await assert.rejects(() => t.manager.moveRule('nope', t.B.id), (e) => e instanceof HttpError && e.status === 404);
  await assert.rejects(() => t.manager.moveRule(rule.id, 'nope'), ValidationError);
  await assert.rejects(() => t.manager.moveRule(rule.id, undefined), ValidationError);
  assert.equal((await t.manager.moveRule(rule.id, t.A.id)).accountId, t.A.id);

  await t.manager.stopAccount(t.B.id);
  await assert.rejects(() => t.manager.moveRule(rule.id, t.B.id), (e) => e instanceof HttpError && e.status === 409);
  assert.equal(t.store.getRule(rule.id).accountId, t.A.id);
});
