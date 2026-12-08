import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { FacebookSession, cookieValue, parseCookieInput, parseSetCookies, verifyFacebook } from '../src/fbSession.js';

const LOGIN_COOKIES = 'c_user=1000123456789; xs=abc123; datr=xyz; sb=sb456';

/** A fake facebook.com: routes "METHOD url" → { status, headers, body }. Records every call. */
function fakeFacebook(routes) {
  const calls = [];
  const fetchFn = async (href, init = {}) => {
    const url = String(href);
    const method = (init.method ?? 'GET').toUpperCase();
    calls.push({ url, method, init });
    const r = routes[`${method} ${url}`] ?? routes[url];
    if (!r) throw new Error(`unexpected fetch ${method} ${url}`);
    return new Response(r.body ?? '', { status: r.status ?? 200, headers: r.headers ?? {} });
  };
  return { fetchFn, calls };
}

describe('cleanCookieJar', () => {
  test('a stored jar with header fragments loads clean', () => {
    const s = FacebookSession.load({ at: '2026-01-01T00:00:00.000Z', cookies: [{ name: 'c_user', value: '1' }, { name: 'Max-Age', value: '31536000' }, { name: 'datr', value: 'x; Path=/' }] });
    assert.deepEqual(s.serialize().cookies, [{ name: 'c_user', value: '1' }, { name: 'datr', value: 'x' }], 'fragments are truncated away, the real cookies they rode in on are kept');
  });
});

describe('parseCookieInput', () => {
  test('header fragments masquerading as cookies are dropped, not folded into the jar', () => {
    assert.deepEqual(parseCookieInput('c_user=1; Max-Age=31536000; datr=ok; Path=/'), [{ name: 'c_user', value: '1' }, { name: 'datr', value: 'ok' }], 'attributes are not cookies');
    assert.deepEqual(parseCookieInput([{ name: 'c_user', value: '1' }, { name: 'SameSite', value: 'Lax' }, { name: 'datr', value: 'x; Path=/'}]), [{ name: 'c_user', value: '1' }, { name: 'datr', value: 'x' }], 'and a fragment-carrying value is truncated to its pair');
  });
  test('reads a pasted Cookie header, a document.cookie string, an object and a list into name/value pairs', () => {
    assert.deepEqual(parseCookieInput('Cookie: c_user=1; xs=2'), [{ name: 'c_user', value: '1' }, { name: 'xs', value: '2' }], 'a request-header label is ignored');
    assert.deepEqual(parseCookieInput('c_user=1;\nxm=3'), [{ name: 'c_user', value: '1' }, { name: 'xm', value: '3' }], 'newlines separate cookies too');
    assert.deepEqual(parseCookieInput({ c_user: '1', xs: '2' }), [{ name: 'c_user', value: '1' }, { name: 'xs', value: '2' }]);
    assert.deepEqual(parseCookieInput([{ name: 'c_user', value: '1' }, 'xs=2']), [{ name: 'c_user', value: '1' }, { name: 'xs', value: '2' }], 'objects and strings mix');
  });

  test('keeps the last of a repeated name and drops pieces that are not name=value', () => {
    assert.deepEqual(parseCookieInput('c_user=1; c_user=2; junk; xs=3'), [{ name: 'c_user', value: '2' }, { name: 'xs', value: '3' }]);
    assert.deepEqual(parseCookieInput(''), []);
    assert.deepEqual(parseCookieInput(null), []);
  });

  test('a value may contain "=" (base64 padding and the like)', () => {
    assert.deepEqual(parseCookieInput('xs=ab=cd='), [{ name: 'xs', value: 'ab=cd=' }]);
  });
});

describe('FacebookSession', () => {
  test('a jar with a c_user is a connection, and one without is not', () => {
    const s = new FacebookSession();
    assert.equal(s.connected, false);
    s.set(LOGIN_COOKIES);
    assert.equal(s.connected, true);
    assert.equal(s.status.userId, '1000123456789', 'the user id is read from c_user');
    assert.equal(cookieValue(s.serialize().cookies, 'c_user'), '1000123456789');

    const none = new FacebookSession();
    none.set('datr=xyz; sb=abc'); // no c_user
    assert.equal(none.connected, false);
  });

  test('survives a save and load round trip, and carries the name it was told', () => {
    const s = new FacebookSession();
    s.set(LOGIN_COOKIES, { name: 'Jane Doe' });
    const back = FacebookSession.load(JSON.parse(JSON.stringify(s.serialize())));
    assert.equal(back.connected, true);
    assert.equal(back.status.userId, '1000123456789');
    assert.equal(back.status.name, 'Jane Doe');
    assert.equal(back.cookieHeader(), 'c_user=1000123456789; xs=abc123; datr=xyz; sb=sb456');
  });

  test('a stored jar with no c_user loads as disconnected', () => {
    const s = FacebookSession.load({ cookies: [{ name: 'datr', value: 'x' }], at: '2020-01-01T00:00:00.000Z', userId: '9' });
    assert.equal(s.connected, false, 'a connection without a user id is not a login');
  });

  test('clear empties the jar', () => {
    const s = new FacebookSession();
    s.set(LOGIN_COOKIES);
    s.clear();
    assert.equal(s.connected, false);
    assert.equal(s.cookieHeader(), '');
  });

  test('headers carry the cookies and a browser user agent', () => {
    const s = new FacebookSession();
    s.set(LOGIN_COOKIES);
    const h = s.headers({ Accept: 'text/html' });
    assert.match(h.Cookie, /^c_user=1000123456789/);
    assert.match(h['User-Agent'], /Mozilla/);
    assert.equal(h.Accept, 'text/html');
  });

  test('every request carries a browser identity, and page fetches add the navigation headers', () => {
    const s = new FacebookSession();
    s.set(LOGIN_COOKIES);
    const h = s.headers();
    assert.ok(h['Accept-Language'] && h['sec-ch-ua'], 'Facebook answers a bare request with a 400 error page, never the real one');
    const p = s.pageHeaders();
    assert.equal(p['sec-fetch-dest'], 'document');
    assert.equal(p['sec-fetch-mode'], 'navigate');
    assert.equal(p.Accept, 'text/html');
    assert.ok(p.Cookie && p['User-Agent'], 'the cookies and the user agent are still there');
  });

  test('post defaults survive a round trip, and unknown values are ignored', () => {
    const s = new FacebookSession();
    s.set(LOGIN_COOKIES);
    assert.deepEqual(s.defaults, { privacy: null, aiLabel: null }, 'nothing is imposed before the owner chooses');
    s.setDefaults({ privacy: 'friends', aiLabel: true });
    s.setDefaults({ privacy: 'boat', aiLabel: 'yes' });
    assert.deepEqual(s.defaults, { privacy: 'friends', aiLabel: true }, 'a value Facebook does not know is ignored');
    const back = FacebookSession.load(JSON.parse(JSON.stringify(s.serialize())));
    assert.deepEqual(back.defaults, { privacy: 'friends', aiLabel: true });
    assert.deepEqual(back.status.defaults, { privacy: 'friends', aiLabel: true }, 'and the status reports them');
    s.clear();
    assert.deepEqual(s.defaults, { privacy: 'friends', aiLabel: true }, 'disconnecting keeps the look — that is not a login');
  });
});

test('an account carries the owner’s own name, and blank means none', () => {
  const s = FacebookSession.load({ cookies: [{ name: 'c_user', value: '42' }] });
  assert.equal(s.status.label, null);
  assert.equal(s.setLabel('  Main profile  '), 'Main profile', 'the name is kept trimmed');
  assert.equal(s.setLabel(''), null, 'blank means none');
  s.setLabel('x'.repeat(80));
  assert.equal(s.status.label.length, 60, 'long names are cut to what fits');
  const round = FacebookSession.load(s.serialize());
  assert.equal(round.status.label, s.status.label, 'the name survives the trip through the store');
});

test('rotated cookies from a response fold into the jar, and the refresh mark survives the store', () => {
  const res = { headers: { getSetCookie: () => ['xs=ROTATED; Path=/; HttpOnly', 'datr=zzz; Expires=Wed, 09 Jun 2027 10:18:14 GMT', 'novalue'] } };
  assert.deepEqual(parseSetCookies(res), [{ name: 'xs', value: 'ROTATED' }, { name: 'datr', value: 'zzz' }], 'attributes and junk lines are dropped');

  const s = FacebookSession.load({ cookies: [{ name: 'c_user', value: '42' }, { name: 'xs', value: 'old' }] });
  assert.equal(s.mergeCookies([{ name: 'xs', value: 'ROTATED' }, { name: 'wd', value: 'new' }]), 2, 'a changed name and a new name');
  assert.equal(s.mergeCookies([{ name: 'xs', value: 'ROTATED' }]), 0, 'the same value changes nothing');
  assert.equal(cookieValue(s.serialize().cookies, 'c_user'), '42', 'what the visit did not touch is kept');
  assert.equal(cookieValue(s.serialize().cookies, 'xs'), 'ROTATED');

  const at = s.markRefreshed();
  assert.match(at, /^\d{4}-\d{2}-\d{2}T/, 'the mark says when Facebook last answered as good');
  assert.equal(s.status.refreshedAt, at);
  const round = FacebookSession.load(s.serialize());
  assert.equal(round.status.refreshedAt, at, 'the mark survives the trip through the store');
  round.clear();
  assert.equal(round.status.refreshedAt, null, 'disconnecting drops it');
});

test('a session carries the expired mark through the store, and fresh cookies or a clear drop it', () => {
  const s = FacebookSession.load({ cookies: [{ name: 'c_user', value: '42' }], at: '2026-01-01T00:00:00.000Z', userId: '42' });
  assert.equal(s.status.expiredAt, null);
  const at = s.markExpired();
  assert.match(at, /^\d{4}-\d{2}-\d{2}T/, 'the mark says when Facebook said it');
  assert.equal(s.status.expiredAt, at);
  const round = FacebookSession.load(s.serialize());
  assert.equal(round.status.expiredAt, at, 'the mark survives the trip through the store');
  assert.equal(round.serialize().expiredAt, at);
  round.set([{ name: 'c_user', value: '43' }]);
  assert.equal(round.status.expiredAt, null, 'fresh cookies are a fresh login');
  s.clearExpired();
  assert.equal(s.status.expiredAt, null);
});

describe('verifyFacebook', () => {
  test('a redirect to the profile means signed in, and reads the id and the name', async () => {
    const { fetchFn } = fakeFacebook({
      'GET https://www.facebook.com/me': { status: 302, headers: { location: 'https://www.facebook.com/profile.php?id=1000123456789', 'set-cookie': 'xs=ROTATED; Path=/' } },
      'GET https://www.facebook.com/profile.php?id=1000123456789': { status: 200, headers: { 'content-type': 'text/html', 'set-cookie': 'datr=P2; Path=/' }, body: '<html><head><title>Jane Doe | Facebook</title></head></html>' },
    });
    const s = new FacebookSession();
    s.set(LOGIN_COOKIES);
    const r = await verifyFacebook({ session: s, fetchFn });
    assert.deepEqual({ connected: r.connected, userId: r.userId, name: r.name, verified: r.verified }, { connected: true, userId: '1000123456789', name: 'Jane Doe', verified: true });
    assert.deepEqual(r.setCookies, [{ name: 'xs', value: 'ROTATED' }, { name: 'datr', value: 'P2' }], 'the tokens Facebook hands back — on the redirect and on the timeline visit — come along, for the caller to fold in');
  });

  test('a redirect to the login page means the cookies are gone, and says so', async () => {
    const { fetchFn } = fakeFacebook({ 'GET https://www.facebook.com/me': { status: 302, headers: { location: 'https://www.facebook.com/login.php?next=1' } } });
    const s = new FacebookSession();
    s.set(LOGIN_COOKIES);
    await assert.rejects(verifyFacebook({ session: s, fetchFn }), (e) => e.status === 409 && /did not accept|expired/i.test(e.message));
  });

  test('a 200 that is the login wall itself is refused, not read as a profile', async () => {
    const { fetchFn } = fakeFacebook({ 'GET https://www.facebook.com/me': { status: 200, headers: { 'content-type': 'text/html' }, body: '<html><head><title>Facebook – log in or sign up</title></head></html>' } });
    const s = new FacebookSession();
    s.set(LOGIN_COOKIES);
    await assert.rejects(verifyFacebook({ session: s, fetchFn }), (e) => e.status === 409 && /did not accept|expired/i.test(e.message));
  });

  test('a redirect anywhere but to a timeline is Facebook answering like a visitor, not a signed-in browser', async () => {
    const { fetchFn } = fakeFacebook({ 'GET https://www.facebook.com/me': { status: 302, headers: { location: 'https://www.facebook.com/' } } });
    const s = new FacebookSession();
    s.set(LOGIN_COOKIES);
    await assert.rejects(verifyFacebook({ session: s, fetchFn }), (e) => e.status === 409 && /did not accept|expired/i.test(e.message));
  });

  test('a network blip keeps the paste rather than rejecting a valid cookie', async () => {
    const fetchFn = async () => {
      throw new Error('socket hang up');
    };
    const s = new FacebookSession();
    s.set(LOGIN_COOKIES);
    const r = await verifyFacebook({ session: s, fetchFn });
    assert.equal(r.connected, true);
    assert.equal(r.verified, false);
    assert.match(r.note, /could not be reached/i);
  });

  test('an empty jar is refused before any request is made', async () => {
    let called = false;
    const fetchFn = async () => ((called = true), new Response(''));
    await assert.rejects(verifyFacebook({ session: new FacebookSession(), fetchFn }), (e) => e.status === 409 && /cookies first/i.test(e.message));
    assert.equal(called, false);
  });
});