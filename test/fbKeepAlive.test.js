// The keep-alive heartbeat: visiting facebook.com with each connected account's cookies on a schedule, folding the
// rotated tokens back into the stored jar, and marking a login that comes back gone the way a failed post marks it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { FacebookSession, cookieValue } from '../src/fbSession.js';
import { startFacebookKeepAlive } from '../src/fbKeepAlive.js';

const sessionWith = (userId, extra = {}) =>
  FacebookSession.load({ cookies: [{ name: 'c_user', value: userId }, { name: 'xs', value: 'old' }], at: '2026-01-01T00:00:00.000Z', userId, ...extra }).serialize();

function fakeStore(accounts) {
  const list = new Map(accounts.map((a) => [a.id, a]));
  return {
    getFacebookAccounts: () => [...list.values()],
    getFacebookAccount: (id) => list.get(id) ?? null,
    setFacebookAccount: (id, state) => void list.set(id, { id, state }),
  };
}

/** A logger that records what it was told, so the tests can assert the visit was logged and not silent. */
const logsOf = () => {
  const logs = [];
  return { logs, info: (m, x) => logs.push(['info', m, x]), warn: (m, x) => logs.push(['warn', m, x]) };
};
const recorded = (logs, lvl, re) => logs.logs.some(([l, m]) => l === lvl && re.test(m));

/** facebook.com as a signed-in browser is answered: /me redirects to the timeline and hands back a rotated token. */
const goodFetch = async (href) => {
  const url = String(href);
  if (url === 'https://www.facebook.com/me')
    return new Response('', { status: 302, headers: { location: 'https://www.facebook.com/profile.php?id=42', 'set-cookie': 'xs=ROTATED; Path=/' } });
  if (url.startsWith('https://www.facebook.com/profile.php')) return new Response('<html><head><title>Jane | Facebook</title></head></html>', { status: 200 });
  throw new Error(`unexpected fetch ${url}`);
};

test('a keep-alive visit folds the rotated cookies in, marks the login as seen good, and says so', async () => {
  const store = fakeStore([{ id: 'a1', state: sessionWith('42') }]);
  const logs = logsOf();
  const ka = startFacebookKeepAlive({ store, fetchFn: goodFetch, log: logs, startDelayMs: 0 });
  await ka.tick();
  ka.stop();

  const st = FacebookSession.load(store.getFacebookAccount('a1').state);
  assert.equal(cookieValue(st.serialize().cookies, 'xs'), 'ROTATED', 'the rotated token replaces the one that was stored');
  assert.equal(cookieValue(st.serialize().cookies, 'c_user'), '42', 'and the rest of the jar is untouched');
  assert.match(st.status.refreshedAt, /^\d{4}-\d{2}-\d{2}T/, 'the account carries when Facebook last answered as good');
  assert.ok(recorded(logs, 'info', /facebook login kept alive/), 'the visit is logged, not silent');
});

test('a login Facebook refuses on the visit is marked expired, the way a failed post marks it', async () => {
  const goneFetch = async () => new Response('', { status: 302, headers: { location: 'https://www.facebook.com/login.php?next=1' } });
  const store = fakeStore([{ id: 'a1', state: sessionWith('42') }]);
  const logs = logsOf();
  const ka = startFacebookKeepAlive({ store, fetchFn: goneFetch, log: logs, startDelayMs: 0 });
  await ka.tick();
  ka.stop();

  assert.match(store.getFacebookAccount('a1').state.expiredAt, /^\d{4}-\d{2}-\d{2}T/, 'the mark is stored, with when');
  assert.ok(recorded(logs, 'warn', /facebook login expired/), 'and said in the log');
});

test('repeated visits keep folding in the newest rotations, and never lose the jar’s identity', async () => {
  const store = fakeStore([{ id: 'a1', state: sessionWith('42') }]);
  let n = 0;
  const fetchFn = async (href) => {
    const url = String(href);
    if (url === 'https://www.facebook.com/me')
      return new Response('', { status: 302, headers: { location: 'https://www.facebook.com/profile.php?id=42', 'set-cookie': `xs=T${(n += 1)}; Path=/` } });
    if (url.startsWith('https://www.facebook.com/profile.php')) return new Response('<html><head><title>Jane | Facebook</title></head></html>', { status: 200 });
    throw new Error(`unexpected fetch ${url}`);
  };
  const ka = startFacebookKeepAlive({ store, fetchFn, startDelayMs: 0 });
  await ka.tick();
  await ka.tick();
  ka.stop();
  const st = FacebookSession.load(store.getFacebookAccount('a1').state);
  const cookies = Object.fromEntries(st.serialize().cookies.map((c) => [c.name, c.value]));
  assert.equal(cookies.c_user, '42', 'the login identity survives every visit');
  assert.equal(cookies.xs, 'T2', 'the newest rotation wins, so the jar never drifts behind the session');
  assert.match(st.status.refreshedAt, /^\d{4}-\d{2}-\d{2}T/);
});

test('a marked login is left alone, and a network blip is not an answer', async () => {
  let calls = 0;
  const store = fakeStore([
    { id: 'marked', state: sessionWith('42', { expiredAt: '2026-12-01T00:00:00.000Z' }) },
    { id: 'blip', state: sessionWith('43') },
  ]);
  const fetchFn = async () => {
    calls += 1;
    throw new Error('socket hang up'); // verifyFacebook swallows this as verified:false — Facebook never answered
  };
  const logs = logsOf();
  const ka = startFacebookKeepAlive({ store, fetchFn, log: logs, startDelayMs: 0 });
  await ka.tick();
  ka.stop();

  assert.equal(calls, 1, 'the marked login is not visited — Facebook refused it recently, another visit will not revive it');
  const blip = store.getFacebookAccount('blip').state;
  assert.equal(blip.refreshedAt ?? null, null, 'a blip is not an answer: no refresh mark');
  assert.equal(blip.expiredAt ?? null, null, 'and no expired mark either — the jar is left as it was');
  assert.ok(recorded(logs, 'warn', /could not reach Facebook/), 'but the blip is worth a log line');
});