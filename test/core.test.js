import assert from 'node:assert/strict';
import fs from 'node:fs';
import { test } from 'node:test';
import { makeCipher } from '../src/crypto.js';
import { findLoopConflict, matchesFilters, normalizeRule, ValidationError } from '../src/rules.js';
import { defaultSettings } from '../src/antiban.js';
import { makeConfig, makeStore } from './helpers.js';

const chat = (id, title = `chat ${id}`) => ({ id: String(id), title });

// ---- crypto -------------------------------------------------------------------

test('cipher round-trips and rejects tampering / wrong key', () => {
  const c = makeCipher('a-long-enough-secret-value');
  const blob = c.encrypt('1BQANOTEuMTA…session');
  assert.equal(c.decrypt(blob), '1BQANOTEuMTA…session');
  assert.notEqual(c.encrypt('x'), c.encrypt('x'), 'random IV per message');

  const parts = blob.split(':');
  parts[3] = Buffer.from('tampered').toString('base64url');
  assert.throws(() => c.decrypt(parts.join(':')));
  assert.throws(() => makeCipher('another-long-enough-secret').decrypt(blob));
  assert.throws(() => makeCipher('short'));
});

// ---- rule validation ----------------------------------------------------------------

test('normalizeRule cleans input and applies defaults', () => {
  const r = normalizeRule({
    accountId: 'a1',
    sources: [chat(-1001), chat(-1001), chat(5)],
    destinations: [chat(-1002)],
    filters: { include: 'Bitcoin, ETH\n  ', exclude: ['spam', 'SPAM'] },
  });
  assert.equal(r.mode, 'forward');
  assert.equal(r.enabled, true);
  assert.deepEqual(r.sources.map((s) => s.id), ['-1001', '5'], 'dedupes sources');
  assert.deepEqual(r.filters, { include: ['Bitcoin', 'ETH'], exclude: ['spam'], content: 'all' });
  assert.match(r.name, /→/);
});

test('normalizeRule rejects bad input', () => {
  const ok = { accountId: 'a1', sources: [chat(1)], destinations: [chat(2)] };
  assert.throws(() => normalizeRule({ ...ok, accountId: '' }), ValidationError);
  assert.throws(() => normalizeRule({ ...ok, sources: [] }), /at least one source/);
  assert.throws(() => normalizeRule({ ...ok, destinations: [] }), /at least one destination/);
  assert.throws(() => normalizeRule({ ...ok, sources: [chat('abc')] }), /Invalid chat id/);
  assert.throws(() => normalizeRule({ ...ok, mode: 'teleport' }), /Mode/);
  assert.throws(() => normalizeRule({ ...ok, filters: { content: 'audio' } }), /Content filter/);
  assert.throws(() => normalizeRule({ ...ok, destinations: [chat(1, 'Same')] }), /both a source and a destination/);
});

test('findLoopConflict blocks chains and cycles per account only', () => {
  const base = { enabled: true, accountId: 'a1' };
  const ab = { ...base, id: 'r1', name: 'A→B', sources: [chat('A')], destinations: [chat('B')] };
  const bc = { ...base, id: 'r2', name: 'B→C', sources: [chat('B')], destinations: [chat('C')] };
  const ba = { ...base, id: 'r3', name: 'B→A', sources: [chat('B')], destinations: [chat('A')] };
  const ad = { ...base, id: 'r4', name: 'A→D', sources: [chat('A')], destinations: [chat('D')] };

  assert.match(findLoopConflict(bc, [ab]), /chains/);
  assert.match(findLoopConflict(ab, [bc]), /chains/);
  assert.match(findLoopConflict(ba, [ab]), /chains/);
  assert.equal(findLoopConflict(ad, [ab]), null, 'fan-out from one source is fine');
  assert.equal(findLoopConflict({ ...bc, accountId: 'other' }, [ab]), null, 'other account is independent');
  assert.equal(findLoopConflict({ ...bc, enabled: false }, [ab]), null, 'disabled rules never conflict');
});

// ---- routes that post with another account ---------------------------------------------

test('normalizeRule: converting Amazon links is off unless it is switched on, and makes the route a copy', () => {
  const ok = { accountId: 'a1', sources: [chat(1)], destinations: [chat(2)] };
  assert.equal(normalizeRule(ok).convertAmazon, false);
  assert.equal(normalizeRule({ ...ok, convertAmazon: 'true' }).convertAmazon, false, 'only a real true counts');
  const on = normalizeRule({ ...ok, mode: 'forward', convertAmazon: true });
  assert.equal(on.convertAmazon, true);
  assert.equal(on.mode, 'copy', 'a forward cannot carry a different text');
  assert.equal(normalizeRule({ ...ok, mode: 'forward' }).mode, 'forward', 'without it a forward stays a forward');
});

test('normalizeRule: the link style is the tagged link unless the short link is chosen, and nothing else is accepted', () => {
  const ok = { accountId: 'a1', sources: [chat(1)], destinations: [chat(2)], convertAmazon: true };
  assert.equal(normalizeRule(ok).linkStyle, 'tag');
  assert.equal(normalizeRule({ ...ok, linkStyle: 'short' }).linkStyle, 'short');
  assert.equal(normalizeRule({ ...ok, linkStyle: 'tag' }).linkStyle, 'tag');
  assert.throws(() => normalizeRule({ ...ok, linkStyle: 'long' }), (e) => e instanceof ValidationError && /Link style/.test(e.message));
  assert.equal(normalizeRule({ ...ok, convertAmazon: false, linkStyle: 'short' }).linkStyle, 'short', 'the choice is remembered while conversion is off');
});

test('normalizeRule: posting to Facebook is off until a connected account is named, and is an extra stop that keeps the mode', () => {
  const ok = { accountId: 'a1', sources: [chat(1)], destinations: [chat(2)] };
  assert.equal(normalizeRule(ok).facebookAccount, null);
  assert.equal(normalizeRule({ ...ok, facebookAccount: '' }).facebookAccount, null, 'an empty pick means off');
  assert.equal(normalizeRule({ ...ok, facebookAccount: true }).facebookAccount, null, 'only a name counts, not an old switch');
  const on = normalizeRule({ ...ok, mode: 'forward', facebookAccount: 'fb-1' });
  assert.equal(on.facebookAccount, 'fb-1');
  assert.equal(on.mode, 'forward', 'posting to Facebook does not change how the message reaches Telegram');
  assert.equal(normalizeRule({ ...ok, mode: 'copy', facebookAccount: 'fb-1' }).mode, 'copy');
  assert.throws(() => normalizeRule({ ...ok, facebookAccount: 'not a name!' }), (e) => e instanceof ValidationError && /Facebook account/.test(e.message));
});

test('a store written before the account list existed migrates its one Facebook blob and its rules', () => {
  const config = makeConfig();
  const cipher = makeCipher(config.sessionSecret);
  const state = { cookies: [{ name: 'c_user', value: '42' }], userId: '42', name: 'Old Account' };
  fs.writeFileSync(
    config.storeFile,
    JSON.stringify({
      version: 1,
      accounts: [],
      rules: [
        { id: 'r1', accountId: 'a1', sources: [chat(1)], destinations: [chat(2)], postToFacebook: true },
        { id: 'r2', accountId: 'a1', sources: [chat(1)], destinations: [chat(2)], postToFacebook: false },
      ],
      facebook: { encrypted: true, data: cipher.encrypt(JSON.stringify(state)) },
    }),
  );
  const store = makeStore(config);
  const accounts = store.getFacebookAccounts();
  assert.equal(accounts.length, 1, 'the old blob became the single account of the list');
  assert.equal(accounts[0].state.name, 'Old Account', 'and still decrypts');
  const rules = store.listRules();
  assert.equal(rules[0].facebookAccount, accounts[0].id, 'a rule that said "also post to Facebook" now names it');
  assert.equal(rules[0].postToFacebook, undefined, 'the old switch is gone');
  assert.equal(rules[1].facebookAccount, null, 'a rule that said no stays off');
});

test('normalizeRule: another account can post; that makes it a copy, and the same account means no change', () => {
  const ok = { accountId: 'a1', sources: [chat(1)], destinations: [chat(2)] };
  const same = normalizeRule({ ...ok, destAccountId: 'a1', mode: 'forward' });
  assert.equal(same.destAccountId, null);
  assert.equal(same.mode, 'forward');
  assert.equal(normalizeRule(ok).destAccountId, null, 'unset stays unset');
  assert.equal(normalizeRule({ ...ok, destAccountId: '' }).destAccountId, null);

  const cross = normalizeRule({ ...ok, destAccountId: 'a2', mode: 'forward' });
  assert.equal(cross.destAccountId, 'a2');
  assert.equal(cross.mode, 'copy', 'the original message only exists for the account that received it');
});

test('normalizeRule: between accounts only shared chats (groups, channels) can feed themselves', () => {
  const ok = { accountId: 'a1', destAccountId: 'a2' };
  // a private chat id is a different conversation for each account: reading A\'s chat with a bot, posting to B\'s chat with it
  assert.doesNotThrow(() => normalizeRule({ ...ok, sources: [chat(7136677258, 'testbot')], destinations: [chat(7136677258, 'testbot')] }));
  // a channel is the same chat for everyone, so reading it and posting into it would repeat forever
  assert.throws(() => normalizeRule({ ...ok, sources: [chat(-1001, 'Deals')], destinations: [chat(-1001, 'Deals')] }), /both a source and a destination/);
  // and within one account any shared id is still refused
  assert.throws(() => normalizeRule({ accountId: 'a1', sources: [chat(5)], destinations: [chat(5)] }), /both a source and a destination/);
});

test('findLoopConflict with a posting account: what B posts is read by B\'s own routes, which ignore it', () => {
  const rule = (id, accountId, destAccountId, from, to) => ({ id, name: id, enabled: true, accountId, destAccountId, sources: [chat(from)], destinations: [chat(to)] });
  // r1 reads on A and posts with B into chat Y; r2 reads Y on B: B never re-forwards its own post, so r2 could never fire
  const r1 = rule('r1', 'A', 'B', 'X', 'Y');
  assert.match(findLoopConflict(rule('r2', 'B', null, 'Y', 'Z'), [r1]), /chains/);
  assert.match(findLoopConflict(r1, [rule('r2', 'B', null, 'Y', 'Z')]), /chains/);
  // …but a route on C reading that chat is somebody else\'s business
  assert.equal(findLoopConflict(rule('r3', 'C', null, 'Y', 'Z'), [r1]), null);
  // the same chat id on another account's side that never meets the poster is fine too
  assert.equal(findLoopConflict(rule('r4', 'A', null, 'Y', 'Z'), [r1]), null, 'A did not post into Y, B did');
});

test('findLoopConflict follows shared chats around different accounts and refuses a circle', () => {
  const rule = (id, accountId, destAccountId, from, to) => ({ id, name: id, enabled: true, accountId, destAccountId, sources: [chat(from)], destinations: [chat(to)] });
  // A reads X, B posts to Y.  C reads Y, D posts to X.  Everyone sees everyone\'s posts in a shared chat: endless.
  const r1 = rule('r1', 'A', 'B', -10, -20);
  const r2 = rule('r2', 'C', 'D', -20, -10);
  assert.match(findLoopConflict(r2, [r1]), /circle|forever/);
  assert.match(findLoopConflict(r1, [r2]), /circle|forever/);

  // a longer circle through a third route is found as well
  const a = rule('a', 'A', 'B', -1, -2);
  const b = rule('b', 'C', 'D', -2, -3);
  const c = rule('c', 'E', 'F', -3, -1);
  assert.match(findLoopConflict(c, [a, b]), /circle|forever/);

  // a straight chain between accounts that never comes back is allowed (it really works: C sees B\'s post)
  assert.equal(findLoopConflict(b, [a]), null);
  // private chats are different conversations per account, so they never close a circle
  assert.equal(findLoopConflict(rule('p2', 'C', 'D', 20, 10), [rule('p1', 'A', 'B', 10, 20)]), null);
  // disabled routes are ignored
  assert.equal(findLoopConflict({ ...r2, enabled: false }, [r1]), null);
  assert.equal(findLoopConflict(r2, [{ ...r1, enabled: false }]), null);
});

test('matchesFilters: keywords are case-insensitive; exclude beats include; content types', () => {
  const text = (t, hasMedia = false) => ({ text: t, hasMedia });
  assert.equal(matchesFilters({}, text('anything')), true);
  assert.equal(matchesFilters({ include: ['btc'] }, text('BTC pumps')), true);
  assert.equal(matchesFilters({ include: ['btc'] }, text('eth pumps')), false);
  assert.equal(matchesFilters({ include: ['btc'], exclude: ['scam'] }, text('btc SCAM')), false);
  assert.equal(matchesFilters({ include: ['btc'] }, text('', true)), false, 'include needs text');
  assert.equal(matchesFilters({ content: 'text' }, text('hi', true)), false);
  assert.equal(matchesFilters({ content: 'text' }, text('hi')), true);
  assert.equal(matchesFilters({ content: 'media' }, text('hi')), false);
  assert.equal(matchesFilters({ content: 'media' }, text('', true)), true);
});

// ---- store ---------------------------------------------------------------------------

test('store keeps sessions encrypted on disk, survives restart, enforces rule invariants', () => {
  const config = makeConfig();
  let store = makeStore(config);
  const acc = store.upsertAccount({ userId: 42, phone: '+1555', username: 'bob', name: 'Bob', session: 'SUPER-SECRET-SESSION-STRING' });

  const raw = fs.readFileSync(config.storeFile, 'utf8');
  assert.ok(!raw.includes('SUPER-SECRET-SESSION-STRING'), 'plaintext session must not hit disk');
  assert.equal(fs.statSync(config.storeFile).mode & 0o777, 0o600);
  assert.equal('session' in store.getAccount(acc.id), false, 'public view hides the session');
  assert.equal(store.getSession(acc.id), 'SUPER-SECRET-SESSION-STRING');

  const rule = store.addRule({ accountId: acc.id, sources: [chat(1)], destinations: [chat(2)] });
  assert.throws(() => store.addRule({ accountId: acc.id, sources: [chat(2)], destinations: [chat(3)] }), /chains/);
  assert.throws(() => store.addRule({ accountId: 'ghost', sources: [chat(1)], destinations: [chat(2)] }), /Unknown account/);

  // restart
  store = makeStore(config);
  assert.equal(store.listAccounts().length, 1);
  assert.equal(store.getSession(acc.id), 'SUPER-SECRET-SESSION-STRING');
  assert.equal(store.listRules()[0].id, rule.id);

  // a rule may be edited without tripping over itself
  const edited = store.updateRule(rule.id, { filters: { include: 'x' }, mode: 'copy' });
  assert.equal(edited.mode, 'copy');
  assert.deepEqual(edited.filters.include, ['x']);

  // logging in again with the same Telegram user replaces the session, no duplicate
  store.upsertAccount({ userId: 42, phone: '+1555', username: 'bob', name: 'Bob', session: 'NEW-SESSION' });
  assert.equal(store.listAccounts().length, 1);
  assert.equal(store.getSession(acc.id), 'NEW-SESSION');

  // removing an account cascades to its rules
  assert.equal(store.removeAccount(acc.id), true);
  assert.equal(store.listRules().length, 0);
});

// ---- anti-ban persistence ----------------------------------------------------------------

test('store: anti-ban settings default to safe, persist across restarts, and reject bad values', () => {
  const config = makeConfig();
  let store = makeStore(config);
  assert.equal(store.getAntiban().preset, 'safe');

  const updated = store.setAntiban({ preset: 'balanced', quietHours: { enabled: true, start: '23:00', end: '06:00', timezone: 'UTC' } });
  assert.equal(updated.preset, 'balanced');
  assert.equal(updated.quietHours.enabled, true);

  assert.throws(() => store.setAntiban({ perMinute: 9999 }), ValidationError);
  assert.equal(store.getAntiban().perMinute, 15, 'a rejected update changes nothing');

  store = makeStore(config);
  assert.equal(store.getAntiban().preset, 'balanced');
  assert.equal(store.getAntiban().quietHours.start, '23:00');
});

test('store: a corrupt settings block falls back to defaults instead of refusing to boot', () => {
  const config = makeConfig();
  fs.writeFileSync(config.storeFile, JSON.stringify({ accounts: [], rules: [], settings: { antiban: { perMinute: -5, preset: 'nope' } } }));
  assert.deepEqual(makeStore(config).getAntiban(), defaultSettings());
});

test('store: per-account anti-ban state is persisted but never exposed with the account', () => {
  const config = makeConfig();
  let store = makeStore(config);
  const acc = store.upsertAccount({ userId: 7, phone: '+1', username: 'u', name: 'U', session: 's' });
  store.setAntibanState(acc.id, { cooldownUntil: 123, cooldownReason: 'flood', strikes: [], buckets: { 5: 2 } });

  assert.equal('antibanState' in store.getAccount(acc.id), false);
  assert.equal('antibanState' in store.listAccounts()[0], false);

  store = makeStore(config);
  assert.equal(store.getAntibanState(acc.id).cooldownUntil, 123);
  assert.equal(store.getAntibanState('missing'), null);
});

test('store: a new login restarts the warm-up clock but keeps the account and its anti-ban state', async () => {
  const store = makeStore(makeConfig());
  const acc = store.upsertAccount({ userId: 9, phone: '+1', username: 'u', name: 'U', session: 'one' });
  store.setAntibanState(acc.id, { cooldownUntil: 999, strikes: [], buckets: {} });
  const first = store.getAccount(acc.id).sessionStartedAt;
  assert.ok(first > 0);

  await new Promise((r) => setTimeout(r, 5));
  store.upsertAccount({ userId: 9, phone: '+1', username: 'u', name: 'U', session: 'two' });
  assert.ok(store.getAccount(acc.id).sessionStartedAt > first, 'new session → warm-up starts over');
  assert.equal(store.getAntibanState(acc.id).cooldownUntil, 999, 'a re-login must not wash away a Telegram limit');
});
