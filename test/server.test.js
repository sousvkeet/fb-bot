import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { AmazonSession } from '../src/amznSession.js';
import { DASH_LOGIN, makeStack, makeTwoAccountStack, startServer, waitFor } from './helpers.js';

// The API token is not a fixture any more: the first sign-in creates it and the tests pick it up from there.
let TOKEN = '';

describe('HTTP API', () => {
  let stack, srv, cookie;

  before(async () => {
    stack = makeStack();
    srv = await startServer(stack);
  });
  after(() => srv.close());

  const call = async (method, path, body, headers = {}) => {
    const res = await fetch(srv.base + path, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(cookie ? { Cookie: cookie } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: res.status, body: await res.json().catch(() => null), headers: res.headers };
  };

  test('serves the dashboard publicly with hardened headers', async () => {
    const res = await fetch(srv.base + '/');
    assert.equal(res.status, 200);
    assert.match(await res.text(), /Telegram Auto-Forward/);
    assert.match(res.headers.get('content-security-policy'), /script-src 'self'/);
    assert.equal(res.headers.get('x-frame-options'), 'DENY');
    assert.equal(res.headers.get('x-powered-by'), null);
  });

  test('API requires the dashboard token', async () => {
    assert.equal((await call('GET', '/api/state')).status, 401);
    assert.equal((await call('POST', '/api/login/qr')).status, 401);
    assert.equal((await call('POST', '/api/session', { ...DASH_LOGIN, password: 'wrong' })).status, 401);
    assert.equal((await call('GET', '/api/token')).status, 401, 'the token is not readable before a sign-in');

    const ok = await call('POST', '/api/session', { ...DASH_LOGIN });
    assert.equal(ok.status, 200);
    const set = ok.headers.get('set-cookie');
    assert.match(set, /HttpOnly/);
    assert.match(set, /SameSite=Strict/);
    cookie = set.split(';')[0];
    assert.equal((await call('GET', '/api/state')).status, 200);

    // signing in is what creates the API token; the dashboard reads it back from here
    const t = await call('GET', '/api/token');
    assert.equal(t.status, 200);
    assert.match(t.body.token, /^[A-Za-z0-9_-]{32,}$/, 'the token is fresh random output');
    TOKEN = t.body.token;
    assert.ok(!set.includes(TOKEN), 'cookie must not contain the token itself');
  });

  test('an unauthenticated caller cannot make the server parse the test-post body', async () => {
    // The 20MB parser for /api/fb/test sits behind an auth pre-check. A malformed body proves the order: parsed
    // first it is a 400 "Invalid JSON" from anyone; refused first it is a 401 without a byte of body read.
    const res = await fetch(srv.base + '/api/fb/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"text":',
    });
    assert.equal(res.status, 401);
    const authed = await fetch(srv.base + '/api/fb/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
      body: '{"text":',
    });
    assert.equal(authed.status, 400, 'the parser still runs — and still answers — for an authenticated caller');
  });

  test('a test post refused for a stale media id leaves no staged photo directory behind', async () => {
    const staged = () => fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('fb-post-')).sort();
    const before = staged();
    const r = await call(
      'POST',
      '/api/fb/test',
      { text: 'hi', photos: [{ name: 'p.png', base64: Buffer.from('notreally-a-png', 'utf8').toString('base64') }], media: ['no-such-id'] },
      { Authorization: `Bearer ${TOKEN}` },
    );
    assert.equal(r.status, 400, 'the stale media id is refused');
    assert.deepEqual(staged(), before, 'and the temp directory the photos were staged in is cleaned up all the same');
  });

  test('API also accepts the token as a Bearer header, for calls from other projects', async () => {
    // no cookie at all — only the header
    const res = await fetch(srv.base + '/api/state', { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 200);
    // a wrong bearer token is a 401, and a cross-origin write with a bearer token is not CSRF-blocked
    const bad = await fetch(srv.base + '/api/state', { headers: { authorization: 'Bearer wrong-token' } });
    assert.equal(bad.status, 401);
    const cross = await fetch(srv.base + '/api/settings/amazon', {
      method: 'PUT',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', origin: 'https://other-project.example' },
      body: JSON.stringify({}),
    });
    assert.equal(cross.status, 200);
    // API answers vary on the auth header
    const vary = (await fetch(srv.base + '/api/state')).headers.get('vary');
    assert.match(vary ?? '', /Authorization/);
  });

  test('the token the sign-in created lives in the data dir, owner-only, and stays the same', async () => {
    assert.ok(TOKEN, 'an earlier test signed in and picked the token up');
    const file = path.join(stack.config.dataDir, '.admin-token');
    assert.equal(fs.readFileSync(file, 'utf8').trim(), TOKEN, 'it is the file, not a copy in memory');
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'owner-only, the posture of store.json');
    const again = await call('GET', '/api/token');
    assert.equal(again.body.token, TOKEN, 'asking twice is the same token');
  });

  test('regenerating replaces the token at once — commands carrying the old one stop working', async () => {
    const r = await call('POST', '/api/token/regenerate');
    assert.equal(r.status, 200);
    assert.notEqual(r.body.token, TOKEN);
    const old = await fetch(srv.base + '/api/state', { headers: { authorization: `Bearer ${TOKEN}` } });
    assert.equal(old.status, 401, 'the old token is dead the moment a new one exists');
    const fresh = await fetch(srv.base + '/api/state', { headers: { authorization: `Bearer ${r.body.token}` } });
    assert.equal(fresh.status, 200);
    TOKEN = r.body.token; // whatever runs after this signs in with the current one
  });

  test('POST /api/amazon/result returns the combined JSON: converted links, product and short link when available', async () => {
    const s2 = makeStack();
    // fake Amazon: it does not know this product, so the result carries the link without a product
    s2.fetchFn = async () => new Response('', { status: 404 });
    const srv2 = await startServer(s2);
    const cookie = (await (await fetch(srv2.base + '/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(DASH_LOGIN) })).headers.get('set-cookie')).split(';')[0];
    const call2 = async (method, path, body) => {
      const res = await fetch(srv2.base + path, {
        method,
        headers: { cookie, 'content-type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    try {
      await s2.store.setAmazon({ tag: 'test-tag-21' });
      const r = await call2('POST', '/api/amazon/result', { text: 'check https://www.amazon.in/dp/B0DQPPZ1T7' });
      assert.equal(r.status, 200);
      assert.equal(r.body.converted, 1);
      const l = r.body.links[0];
      assert.equal(l.status, 'ok');
      assert.equal(l.url, 'https://www.amazon.in/dp/B0DQPPZ1T7?tag=test-tag-21');
      assert.equal(l.asin, 'B0DQPPZ1T7');
      // the fake Amazon does not know the product: the result reports it instead of failing the whole call
      assert.equal(l.product?.asin, 'B0DQPPZ1T7');
      assert.match(l.product?.error ?? '', /does not know this product/);
      const empty = await call2('POST', '/api/amazon/result', { text: '  ' });
      assert.equal(empty.status, 400);
    } finally {
      srv2.close();
    }
  });

  test('a route can convert Amazon links: it is stored, makes the route a copy, survives other edits, and the state says whether a tag exists', async () => {
    const s3 = makeStack();
    const srv3 = await startServer(s3);
    const cookie3 = (await (await fetch(srv3.base + '/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(DASH_LOGIN) })).headers.get('set-cookie')).split(';')[0];
    const call3 = async (method, path, body) => {
      const res = await fetch(srv3.base + path, { method, headers: { cookie: cookie3, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    try {
      const acc = s3.store.upsertAccount({ userId: 5, phone: '+1', username: 'u', name: 'U', session: 's' });
      const chat = (id, title) => ({ id: String(id), title });
      assert.equal((await call3('GET', '/api/state')).body.amazon.tagged, false, 'no tag yet: the dashboard can warn');

      const made = await call3('POST', '/api/rules', { accountId: acc.id, sources: [chat(-100, 'News')], destinations: [chat(-200, 'Archive')], mode: 'forward', convertAmazon: true });
      assert.equal(made.status, 201);
      assert.equal(made.body.convertAmazon, true);
      assert.equal(made.body.mode, 'copy');

      const off = await call3('PATCH', `/api/rules/${made.body.id}`, { enabled: false });
      assert.equal(off.body.convertAmazon, true, 'an unrelated edit does not switch it off');
      assert.equal(made.body.linkStyle, 'tag', 'the tagged link unless the short link is chosen');
      const short = await call3('PATCH', `/api/rules/${made.body.id}`, { linkStyle: 'short' });
      assert.equal(short.body.linkStyle, 'short');
      assert.equal((await call3('PATCH', `/api/rules/${made.body.id}`, { enabled: true })).body.linkStyle, 'short', 'an unrelated edit keeps it');
      const bad = await call3('PATCH', `/api/rules/${made.body.id}`, { linkStyle: 'long' });
      assert.equal(bad.status, 400);
      assert.match(bad.body.error, /Link style/);
      assert.equal((await call3('GET', '/api/state')).body.rules[0].linkStyle, 'short', 'a rejected change changes nothing');
      const undone = await call3('PATCH', `/api/rules/${made.body.id}`, { convertAmazon: false, mode: 'forward' });
      assert.equal(undone.body.convertAmazon, false);
      assert.equal(undone.body.mode, 'forward');
      assert.equal((await call3('GET', '/api/state')).body.rules[0].convertAmazon, false);

      await call3('PUT', '/api/settings/amazon', { stores: { 'amazon.in': 'shop-21' } });
      assert.equal((await call3('GET', '/api/state')).body.amazon.tagged, true, 'a tag for one store is enough to count');
    } finally {
      srv3.close();
    }
  });

  test('cross-origin writes are rejected', async () => {
    const r = await call('POST', '/api/login/qr', undefined, { Origin: 'https://evil.example' });
    assert.equal(r.status, 403);
  });

  test('phone login end-to-end over HTTP, then the account shows up in state', async () => {
    const start = await call('POST', '/api/login/phone', { phone: '+1 415 555 0123' });
    assert.equal(start.status, 201);
    const id = start.body.id;
    await waitFor(async () => (await call('GET', `/api/login/${id}`)).body.status === 'awaiting_code');

    const bad = await call('POST', `/api/login/${id}/code`, { code: 'xx' });
    assert.equal(bad.status, 400);
    assert.equal((await call('POST', `/api/login/${id}/code`, { code: '12345' })).status, 200);
    await waitFor(async () => (await call('GET', `/api/login/${id}`)).body.status === 'success');

    const state = (await call('GET', '/api/state')).body;
    assert.equal(state.setup.apiConfigured, true);
    assert.equal(state.accounts.length, 1);
    assert.equal(state.accounts[0].status.state, 'online');
    assert.ok(!JSON.stringify(state).includes('SESSION-'), 'session strings never leave the server');
  });

  test('state tells the dashboard whether messages are reaching each account', async () => {
    const state = (await call('GET', '/api/state')).body;
    const l = state.accounts[0].listening;
    assert.equal(l.events, 0);
    assert.deepEqual(l.strangers, []);
    assert.equal(typeof l.since, 'number');
  });

  test('bad phone number is a 400 with a helpful message', async () => {
    const r = await call('POST', '/api/login/phone', { phone: 'abc' });
    assert.equal(r.status, 400);
    assert.match(r.body.error, /international format/);
  });

  test('anti-ban settings: visible in state, editable, validated, applied immediately', async () => {
    const state = (await call('GET', '/api/state')).body;
    assert.equal(state.antiban.settings.preset, 'safe');
    assert.deepEqual(Object.keys(state.antiban.presets).sort(), ['balanced', 'fast', 'safe']);
    assert.equal(typeof state.accounts[0].antiban.sentDay, 'number', 'each account reports its live usage');

    const put = await call('PUT', '/api/settings/antiban', { preset: 'balanced', quietHours: { enabled: true, start: '23:00', end: '06:00', timezone: 'UTC' } });
    assert.equal(put.status, 200);
    assert.equal(put.body.settings.preset, 'balanced');
    assert.equal((await call('GET', '/api/settings/antiban')).body.settings.quietHours.enabled, true);

    const bad = await call('PUT', '/api/settings/antiban', { perMinute: 0 });
    assert.equal(bad.status, 400);
    assert.match(bad.body.error, /Messages per minute/);
    assert.equal((await call('PUT', '/api/settings/antiban', { quietHours: { timezone: 'Nowhere/City' } })).status, 400);
    assert.equal((await call('GET', '/api/settings/antiban')).body.settings.preset, 'balanced', 'rejected updates change nothing');

    assert.equal((await call('PUT', '/api/settings/antiban', { preset: 'safe', quietHours: { enabled: false } })).status, 200);
  });

  test('anti-ban settings need the dashboard token and reject cross-origin writes', async () => {
    const noCookie = await fetch(srv.base + '/api/settings/antiban');
    assert.equal(noCookie.status, 401);
    const evil = await call('PUT', '/api/settings/antiban', { preset: 'fast' }, { Origin: 'https://evil.example' });
    assert.equal(evil.status, 403);
    assert.equal((await call('GET', '/api/settings/antiban')).body.settings.preset, 'safe');
  });

  test('rules CRUD with validation', async () => {
    const accountId = (await call('GET', '/api/state')).body.accounts[0].id;
    const chat = (id, title) => ({ id: String(id), title });
    const payload = { accountId, name: 'News', sources: [chat(-100, 'News')], destinations: [chat(-200, 'Archive')], mode: 'copy', filters: { include: 'btc', content: 'text' } };

    const created = await call('POST', '/api/rules', payload);
    assert.equal(created.status, 201);
    const ruleId = created.body.id;

    assert.equal((await call('POST', '/api/rules', { ...payload, destinations: [chat(-100, 'News')] })).status, 400);
    assert.equal((await call('POST', '/api/rules', { ...payload, sources: [chat(-200, 'Archive')], destinations: [chat(-300, 'X')] })).status, 400, 'chain');
    assert.equal((await call('POST', '/api/rules', { ...payload, accountId: 'nope' })).status, 400);

    const patched = await call('PATCH', `/api/rules/${ruleId}`, { enabled: false });
    assert.equal(patched.body.enabled, false);
    assert.equal(patched.body.mode, 'copy', 'untouched fields survive a partial update');

    const listed = (await call('GET', '/api/state')).body.rules;
    assert.equal(listed.length, 1);
    assert.deepEqual(listed[0].stats, { forwarded: 0, failed: 0, lastAt: null });

    assert.equal((await call('PATCH', '/api/rules/missing', { enabled: true })).status, 404);
    assert.equal((await call('DELETE', `/api/rules/${ruleId}`)).status, 200);
    assert.equal((await call('DELETE', `/api/rules/${ruleId}`)).status, 404);
  });

  test('malformed JSON is a 400, unknown API routes a 404', async () => {
    const res = await fetch(srv.base + '/api/rules', { method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: '{oops' });
    assert.equal(res.status, 400);
    assert.equal((await call('GET', '/api/nope')).status, 404);
  });

  test('removing the account over HTTP', async () => {
    const accountId = (await call('GET', '/api/state')).body.accounts[0].id;
    assert.equal((await call('DELETE', `/api/accounts/${accountId}`)).status, 200);
    assert.equal((await call('GET', '/api/state')).body.accounts.length, 0);
  });

  test('token brute force is rate limited', async () => {
    let last;
    for (let i = 0; i < 11; i++) last = await call('POST', '/api/session', { ...DASH_LOGIN, password: `guess-${i}` });
    assert.equal(last.status, 429);
    // even the right token is refused while locked out
    assert.equal((await call('POST', '/api/session', { ...DASH_LOGIN })).status, 429);
  });
});

test('without API credentials the dashboard says so and logins are refused (no per-user api id/hash)', async () => {
  const s = makeStack({ env: { TELEGRAM_API_ID: '', TELEGRAM_API_HASH: '' } });
  const srv = await startServer(s);
  try {
    const login = await fetch(srv.base + '/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(DASH_LOGIN) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const state = await (await fetch(srv.base + '/api/state', { headers: { Cookie: cookie } })).json();
    assert.equal(state.setup.apiConfigured, false);
    const qr = await fetch(srv.base + '/api/login/qr', { method: 'POST', headers: { Cookie: cookie } });
    assert.equal(qr.status, 503);
    assert.match((await qr.json()).error, /TELEGRAM_API_ID/);
  } finally {
    await srv.close();
  }
});

const BOT = { id: '7136677258', title: 'testbot' };
const AFFILIATE = { id: '8204685054', title: 'AFFILIATE BOT' };

async function wrongAccountSetup(dialogs) {
  const t = await makeTwoAccountStack({ dialogs });
  const srv = await startServer(t);
  const login = await fetch(srv.base + '/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(DASH_LOGIN) });
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const call = async (method, path, body) => {
    const res = await fetch(srv.base + path, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
    return { status: res.status, body: await res.json() };
  };
  const rule = t.store.addRule({ accountId: t.A.id, sources: [BOT], destinations: [AFFILIATE], mode: 'copy' });
  const hintOf = async () => (await call('GET', '/api/state')).body.rules.find((r) => r.id === rule.id).hint;
  return { t, srv, call, rule, hintOf };
}

test('a route on the wrong account is flagged in /api/state and moved with POST /api/rules/:id/move', async () => {
  const { t, srv, call, rule, hintOf } = await wrongAccountSetup({ A: [BOT, AFFILIATE], B: [BOT, AFFILIATE] });
  try {
    assert.equal(await hintOf(), null, 'nothing has arrived yet: no accusation');
    await t.hear('B', BOT.id);
    assert.deepEqual(await hintOf(), { kind: 'other_account', accountId: t.B.id, label: t.B.label, chat: BOT });

    // "read on B, keep posting with A": needs only B to see the source
    const split = await call('POST', `/api/rules/${rule.id}/move`, { accountId: t.B.id, keepPosting: true });
    assert.equal(split.status, 200);
    assert.equal(split.body.accountId, t.B.id);
    assert.equal(split.body.destAccountId, t.A.id);
    assert.equal(await hintOf(), null, 'the hint is gone once the route reads where the messages arrive');

    // …and the other choice, moving everything, still works for a route that is not split
    const whole = await call('POST', `/api/rules/${rule.id}/move`, { accountId: t.A.id });
    assert.equal(whole.status, 200);
    assert.equal(whole.body.accountId, t.A.id);
  } finally {
    await srv.close();
  }
});

test('moving a route is refused with an explanation when the other account cannot see its chats, and for bad input', async () => {
  const { t, srv, call, rule } = await wrongAccountSetup({ B: [BOT] }); // B never started AFFILIATE BOT
  try {
    const refused = await call('POST', `/api/rules/${rule.id}/move`, { accountId: t.B.id });
    assert.equal(refused.status, 400);
    assert.match(refused.body.error, /Coders can't see AFFILIATE BOT.*press Start/);
    assert.equal(t.store.getRule(rule.id).accountId, t.A.id, 'nothing changed');

    assert.equal((await call('POST', '/api/rules/nope/move', { accountId: t.B.id })).status, 404);
    assert.equal((await call('POST', `/api/rules/${rule.id}/move`, { accountId: 'nope' })).status, 400);
    assert.equal((await call('POST', `/api/rules/${rule.id}/move`, {})).status, 400);
  } finally {
    await srv.close();
  }
});

test('routes that post with another account: created over HTTP, forced to copy, validated, and the state says so', async () => {
  const t = await makeTwoAccountStack();
  const srv = await startServer(t);
  try {
    const login = await fetch(srv.base + '/api/session', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(DASH_LOGIN) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const call = async (method, path, body) => {
      const res = await fetch(srv.base + path, { method, headers: { 'Content-Type': 'application/json', Cookie: cookie }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json() };
    };
    const base = { accountId: t.A.id, sources: [BOT], destinations: [AFFILIATE], mode: 'forward' };

    const made = await call('POST', '/api/rules', { ...base, destAccountId: t.B.id });
    assert.equal(made.status, 201);
    assert.equal(made.body.destAccountId, t.B.id);
    assert.equal(made.body.mode, 'copy');

    const state = (await call('GET', '/api/state')).body;
    assert.equal(state.rules.find((r) => r.id === made.body.id).destAccountId, t.B.id);
    assert.equal(state.limits.copyMaxMb, 25, 'the dashboard can tell people the size limit');

    const unknown = await call('POST', '/api/rules', { ...base, destAccountId: 'nobody' });
    assert.equal(unknown.status, 400);
    assert.match(unknown.body.error, /Unknown account to post with/);

    // switching it back to the same account makes it an ordinary route again
    const back = await call('PATCH', `/api/rules/${made.body.id}`, { destAccountId: '' });
    assert.equal(back.body.destAccountId, null);
  } finally {
    await srv.close();
  }
});

test('GET /api/events is a live stream for signed-in users: it carries what the forwarders do, and lets go when the page closes', async () => {
  const s = makeStack();
  const srv = await startServer(s);
  try {
    assert.equal((await fetch(srv.base + '/api/events')).status, 401, 'the stream needs the dashboard token like everything else');
    const login = await fetch(srv.base + '/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(DASH_LOGIN) });
    const cookie = login.headers.get('set-cookie').split(';')[0];

    const stop = new AbortController();
    const res = await fetch(srv.base + '/api/events', { headers: { cookie }, signal: stop.signal });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/event-stream/);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let seen = '';
    const until = async (done) => {
      const deadline = Date.now() + 3000;
      while (!done(seen)) {
        const chunk = await Promise.race([reader.read(), new Promise((r) => setTimeout(() => r({ timedOut: true }), Math.max(1, deadline - Date.now())))]);
        assert.ok(!chunk.timedOut && !chunk.done, `the stream stopped before it said what was expected. It said: ${JSON.stringify(seen)}`);
        seen += decoder.decode(chunk.value, { stream: true });
      }
    };

    await until((t) => t.includes('retry: 3000'));
    assert.equal(s.activity.subscribers, 1);
    s.activity.arrived({ ruleId: 'r1', destination: 'Archive' });
    s.activity.push({ ruleId: 'r1', kind: 'sent', preview: 'hi' });
    await until((t) => (t.match(/^data: /gm) ?? []).length >= 2);
    const events = [...seen.matchAll(/^data: (.*)$/gm)].map((m) => JSON.parse(m[1]));
    assert.deepEqual(events.map((e) => e.type), ['arrived', 'activity']);
    assert.equal(events[0].destination, 'Archive');
    assert.equal(events[1].entry.kind, 'sent');

    stop.abort();
    await waitFor(() => s.activity.subscribers === 0);
  } finally {
    await srv.close();
  }
});

test('the state says whether Amazon is connected, which is what short links need', async () => {
  const s = makeStack();
  const srv = await startServer(s);
  const cookieOf = async (base) => (await fetch(base + '/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(DASH_LOGIN) })).headers.get('set-cookie').split(';')[0];
  try {
    const state = async () => (await (await fetch(srv.base + '/api/state', { headers: { cookie: await cookieOf(srv.base) } })).json()).amazon;
    assert.equal((await state()).connected, false);
  } finally {
    await srv.close();
  }

  const linked = new AmazonSession();
  linked.absorbSetCookies(['session-id=abc; Domain=.amazon.in; Path=/'], 'www.amazon.in', '/');
  linked.markConnected('owner@example.com');
  const s2 = makeStack();
  s2.store.setAmznSession(linked.serialize());
  const srv2 = await startServer(s2);
  try {
    const amazon = (await (await fetch(srv2.base + '/api/state', { headers: { cookie: await cookieOf(srv2.base) } })).json()).amazon;
    assert.equal(amazon.connected, true);
  } finally {
    await srv2.close();
  }
});

// ---- Facebook (posting to a personal profile) -----------------------------------------

/** Sign in over the dashboard token and return the session cookie, the way the browser does. */
async function fbCookie(base) {
  const res = await fetch(base + '/api/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(DASH_LOGIN) });
  return res.headers.get('set-cookie').split(';')[0];
}

/** A fake facebook.com for the login check, plus a fake browser poster for the post. Records every call. */
function fakeFacebook({ userId = '1000999', name = 'Jane Doe', postId = 'p1', rotatedCookie = null } = {}) {
  const calls = [];
  const posted = [];
  const fetchFn = async (href, init = {}) => {
    const url = String(href);
    const method = (init.method ?? 'GET').toUpperCase();
    calls.push({ url, method, init });
    if (url === 'https://www.facebook.com/me')
      return new Response('', { status: 302, headers: { location: `https://www.facebook.com/profile.php?id=${userId}`, ...(rotatedCookie ? { 'set-cookie': `xs=${rotatedCookie}; Path=/` } : {}) } });
    if (url === `https://www.facebook.com/profile.php?id=${userId}`) return new Response(`<html><head><title>${name} | Facebook</title></head></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
    throw new Error(`unexpected fetch ${method} ${url}`);
  };
  // the post goes through a real browser in production; here we stand in for it
  const fbPoster = async (text, link = null, options = {}) => {
    posted.push({ text, link, options });
    return { id: postId, url: null, text };
  };
  return { fetchFn, calls, fbPoster, posted };
}

test('Facebook: refreshing an expired account keeps its id, name and defaults', async () => {
  const stack = makeStack();
  const fake = fakeFacebook({ userId: '1000999', name: 'Jane Doe', rotatedCookie: 'ROT9' });
  // the server captures fetchFn once at startup, so it is a single function reading a flag — flip the flag
  // to answer like a Facebook that has forgotten the jar (the login wall), then flip it back
  let expired = false;
  stack.fetchFn = async (href, init = {}) => (expired ? new Response('', { status: 302, headers: { location: 'https://www.facebook.com/login.php?next=1' } }) : fake.fetchFn(href, init));
  stack.fbPoster = fake.fbPoster;
  const srv = await startServer(stack);
  try {
    const cookie = await fbCookie(srv.base);
    const call = async (method, path, body) => {
      const res = await fetch(srv.base + path, { method, headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    };

    const conn = await call('POST', '/api/fb/connect', { cookie: 'c_user=1000999; xs=abc123', label: 'Shop page' });
    await call('PUT', '/api/fb/defaults', { id: conn.body.id, privacy: 'friends', aiLabel: true });

    // mark it the way an expired login is: a check answered by a Facebook that no longer knows the jar
    expired = true;
    const gone = await call('POST', '/api/fb/check', { id: conn.body.id });
    assert.equal(gone.status, 200);
    assert.match(gone.body.expiredAt, /^\d{4}-\d{2}-\d{2}T/, 'the account is marked expired');

    // fresh cookies for the same account: the jar is replaced, everything else about the account stays
    expired = false;
    const r = await call('POST', '/api/fb/replace', { id: conn.body.id, cookie: 'c_user=1000999; xs=old-jar' });
    assert.equal(r.status, 200);
    assert.equal(r.body.id, conn.body.id, 'the same account — routes naming it keep working');
    assert.equal(r.body.expiredAt, null, 'the expired mark is cleared');
    assert.equal(r.body.label, 'Shop page', 'the name the owner gave it is kept');
    assert.deepEqual(r.body.defaults, { privacy: 'friends', aiLabel: true }, 'and its defaults');
    assert.match(r.body.refreshedAt, /^\d{4}-\d{2}-\d{2}T/);
    const stored = stack.store.getFacebookAccount(conn.body.id).state;
    assert.equal(stored.cookies.find((c) => c.name === 'xs').value, 'ROT9', 'the fresh jar is stored, with the token Facebook handed back folded in');

    const st = (await call('GET', '/api/fb/status')).body;
    assert.equal(st.accounts.length, 1, 'still exactly one account');

    const unknown = await call('POST', '/api/fb/replace', { id: 'no-such-account', cookie: 'c_user=1; xs=2' });
    assert.equal(unknown.status, 400);
    const noUser = await call('POST', '/api/fb/replace', { id: conn.body.id, cookie: 'datr=xyz' });
    assert.equal(noUser.status, 400, 'a paste with no user id is refused');
  } finally {
    await srv.close();
  }
});

test('Facebook: the canonical names — the account in the path, the post on /api/fb/posts', async () => {
  const stack = makeStack();
  const fake = fakeFacebook({ userId: '1000999', name: 'Jane Doe' });
  stack.fetchFn = fake.fetchFn;
  stack.fbPoster = fake.fbPoster;
  const srv = await startServer(stack);
  try {
    const cookie = await fbCookie(srv.base);
    const call = async (method, path, body) => {
      const res = await fetch(srv.base + path, { method, headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    };

    assert.deepEqual((await call('GET', '/api/fb/accounts')).body.accounts, [], 'listing starts empty');

    // connect: no id anywhere — the server hands one back
    const conn = await call('POST', '/api/fb/accounts', { cookie: 'c_user=1000999; xs=abc123', label: 'Shop page' });
    assert.equal(conn.status, 200);
    assert.equal(conn.body.name, 'Jane Doe');
    assert.match(conn.body.id, /^[\w-]+$/);
    assert.equal((await call('GET', '/api/fb/accounts')).body.accounts.length, 1, 'and the list shows it');

    // the per-account calls: the id rides in the path, the body carries only what the call is about
    const defs = await call('PUT', `/api/fb/accounts/${conn.body.id}/defaults`, { privacy: 'friends', aiLabel: true });
    assert.equal(defs.status, 200);
    assert.equal(defs.body.id, conn.body.id, 'the answer names the account the path pointed at');
    assert.deepEqual(defs.body.defaults, { privacy: 'friends', aiLabel: true });

    const checked = await call('POST', `/api/fb/accounts/${conn.body.id}/check`);
    assert.equal(checked.status, 200);
    assert.equal(checked.body.expiredAt, null, 'a live login is not marked expired');

    const refreshed = await call('POST', `/api/fb/accounts/${conn.body.id}/cookies`, { cookie: 'c_user=1000999; xs=old-jar' });
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.body.id, conn.body.id, 'the same account — posts naming it keep working');

    const unknown = await call('POST', '/api/fb/accounts/no-such-account/check');
    assert.equal(unknown.status, 400, 'an id that names no account is refused, as it always was');

    // the post itself: /api/fb/posts, the profile picked by accountId in the body
    const posted = await call('POST', '/api/fb/posts', { text: 'hello facebook', accountId: conn.body.id });
    assert.equal(posted.status, 200);
    assert.equal(posted.body.id, 'p1');
    assert.equal(fake.posted.at(-1).text, 'hello facebook');
    assert.equal(fake.posted.at(-1).options.accountId, conn.body.id, 'through the account the body named');

    // disconnect is a DELETE on the account itself — no body, and the answer is the account list
    const disc = await call('DELETE', `/api/fb/accounts/${conn.body.id}`);
    assert.equal(disc.status, 200);
    assert.deepEqual(disc.body.accounts, []);
    assert.equal((await call('DELETE', '/api/fb/accounts/no-such-account')).status, 400, 'removing what is not there is refused, as it always was');
  } finally {
    await srv.close();
  }
});

test('Facebook: connect with pasted cookies, see it in state, post a test, disconnect', async () => {
  const stack = makeStack();
  const fake = fakeFacebook({ rotatedCookie: 'ROT123' }); // Facebook hands a rotated token back with the confirmation
  stack.fetchFn = fake.fetchFn;
  stack.fbPoster = fake.fbPoster;
  const srv = await startServer(stack);
  try {
    const cookie = await fbCookie(srv.base);
    const call = async (method, path, body) => {
      const res = await fetch(srv.base + path, { method, headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    };

    assert.equal((await call('GET', '/api/state')).body.facebook.connected, false, 'not connected to start with');

    const noUser = await call('POST', '/api/fb/connect', { cookie: 'datr=xyz; sb=abc' });
    assert.equal(noUser.status, 400);
    assert.match(noUser.body.error, /c_user/, 'a paste with no user id is refused');

    const conn = await call('POST', '/api/fb/connect', { cookie: 'c_user=1000999; xs=abc123; datr=xyz' });
    assert.equal(conn.status, 200);
    assert.equal(conn.body.connected, true);
    assert.equal(conn.body.userId, '1000999');
    assert.equal(conn.body.name, 'Jane Doe', 'the name is read from the profile');
    assert.match(conn.body.id, /^[\w-]+$/, 'and the server hands back the new account id');

    assert.equal((await call('GET', '/api/state')).body.facebook.connected, true, 'state shows it connected');
    const state = (await call('GET', '/api/state')).body.facebook;
    const [listed] = state.accounts;
    assert.deepEqual({ id: listed.id, name: listed.name, userId: listed.userId, label: listed.label, expired: listed.expired }, { id: conn.body.id, name: 'Jane Doe', userId: '1000999', label: null, expired: false }, 'the account is listed for the route editor');
    assert.match(listed.refreshedAt, /^\d{4}-\d{2}-\d{2}T/, 'connecting records that Facebook answered the jar as good');
    const storedCookies = stack.store.getFacebookAccount(conn.body.id).state.cookies;
    assert.equal(storedCookies.find((c) => c.name === 'xs').value, 'ROT123', 'the token Facebook handed back replaces the pasted one');
    const st = (await call('GET', '/api/fb/status')).body;
    assert.equal(st.accounts.length, 1);
    assert.equal(st.accounts[0].id, conn.body.id);
    assert.equal(st.accounts[0].name, 'Jane Doe');

    const posted = await call('POST', '/api/fb/test', { text: 'hello facebook', accountId: conn.body.id });
    assert.equal(posted.status, 200);
    assert.equal(posted.body.id, 'p1');
    assert.equal(fake.posted.length, 1, 'the test post went out once');
    assert.equal(fake.posted[0].text, 'hello facebook', 'carrying the text the owner typed');
    assert.equal(fake.posted[0].options.accountId, conn.body.id, 'through the account that was picked');

    const noId = await call('POST', '/api/fb/disconnect', {});
    assert.equal(noId.status, 400, 'disconnecting has to say which account');
    const disc = await call('POST', '/api/fb/disconnect', { id: conn.body.id });
    assert.deepEqual(disc.body.accounts, []);
    assert.equal((await call('GET', '/api/state')).body.facebook.connected, false, 'and state follows');
  } finally {
    await srv.close();
  }
});

test('Facebook: several accounts side by side, each with its own defaults, test post and removal', async () => {
  const stack = makeStack();
  // a facebook.com that answers "who am I" from the c_user in the pasted cookies, so the two accounts differ
  const fake = fakeFacebook();
  stack.fetchFn = async (href, init = {}) => {
    const url = String(href);
    if (url === 'https://www.facebook.com/me') {
      const cu = /c_user=(\d+)/.exec(init.headers?.Cookie ?? init.headers?.cookie ?? '')?.[1];
      return new Response('', { status: 302, headers: { location: `https://www.facebook.com/profile.php?id=${cu}` } });
    }
    const id = /profile\.php\?id=(\d+)/.exec(url)?.[1];
    const name = id === '111' ? 'Jane Doe' : 'John Roe';
    return new Response(`<html><head><title>${name} | Facebook</title></head></html>`, { status: 200, headers: { 'content-type': 'text/html' } });
  };
  stack.fbPoster = fake.fbPoster;
  const srv = await startServer(stack);
  try {
    const cookie = await fbCookie(srv.base);
    const call = async (method, path, body) => {
      const res = await fetch(srv.base + path, { method, headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    };

    const a1 = await call('POST', '/api/fb/connect', { cookie: 'c_user=111; xs=x' });
    const a2 = await call('POST', '/api/fb/connect', { cookie: 'c_user=222; xs=y' });
    assert.equal(a1.body.name, 'Jane Doe');
    assert.equal(a2.body.name, 'John Roe', 'each paste is checked and named on its own');
    assert.notEqual(a1.body.id, a2.body.id);

    const st = (await call('GET', '/api/fb/status')).body;
    assert.equal(st.accounts.length, 2);
    assert.deepEqual((await call('GET', '/api/state')).body.facebook.accounts.map((a) => a.name).sort(), ['Jane Doe', 'John Roe']);

    await call('PUT', '/api/fb/defaults', { id: a2.body.id, privacy: 'only-me', aiLabel: true });
    assert.equal(stack.store.getFacebookAccount(a2.body.id).state.defaults.privacy, 'only-me');
    assert.notEqual(stack.store.getFacebookAccount(a1.body.id).state.defaults.privacy, 'only-me', 'the other account keeps its own defaults');

    const posted = await call('POST', '/api/fb/test', { text: 'hi from two', accountId: a2.body.id });
    assert.equal(posted.status, 200);
    assert.equal(fake.posted.at(-1).options.accountId, a2.body.id, 'the test post names the account it goes through');

    const disc = await call('POST', '/api/fb/disconnect', { id: a1.body.id });
    assert.equal(disc.status, 200);
    assert.deepEqual(disc.body.accounts.map((a) => a.id), [a2.body.id], 'only the other one is left');
    assert.equal((await call('GET', '/api/state')).body.facebook.connected, true, 'and the app is still connected');
    const rest = await call('POST', '/api/fb/disconnect', { id: a2.body.id });
    assert.deepEqual(rest.body.accounts, []);
    assert.equal((await call('GET', '/api/state')).body.facebook.connected, false);
  } finally {
    await srv.close();
  }
});

test('Facebook: an account can be named, and names stay unique', async () => {
  const stack = makeStack();
  stack.fetchFn = fakeFacebook().fetchFn;
  const srv = await startServer(stack);
  try {
    const cookie = await fbCookie(srv.base);
    const call = async (method, path, body) => {
      const res = await fetch(srv.base + path, { method, headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    };

    const a1 = await call('POST', '/api/fb/connect', { cookie: 'c_user=1000999; xs=abc', label: ' Main profile ' });
    assert.equal(a1.body.label, 'Main profile', 'the name is kept trimmed');
    assert.equal((await call('GET', '/api/fb/status')).body.accounts[0].label, 'Main profile');
    assert.equal((await call('GET', '/api/state')).body.facebook.accounts[0].label, 'Main profile', 'the route editor sees it too');

    const dup = await call('POST', '/api/fb/connect', { cookie: 'c_user=1000999; xs=abc', label: 'main profile' });
    assert.equal(dup.status, 400, 'the same name twice is refused, whatever the case');
    assert.match(dup.body.error, /already uses that name/);

    const a2 = await call('POST', '/api/fb/connect', { cookie: 'c_user=1000888; xs=def', label: 'Shop page' });
    assert.equal(a2.status, 200);
    assert.deepEqual((await call('GET', '/api/fb/status')).body.accounts.map((a) => a.label).sort(), ['Main profile', 'Shop page']);

    const anon = await call('POST', '/api/fb/connect', { cookie: 'c_user=1000777; xs=ghi' });
    assert.equal(anon.body.label, null, 'a name is optional');
  } finally {
    await srv.close();
  }
});

test('Facebook: checking a login marks it expired when Facebook says gone, and clears it when good', async () => {
  const stack = makeStack();
  let gone = false;
  stack.fetchFn = async (href) => {
    const url = String(href);
    if (url === 'https://www.facebook.com/me') {
      if (gone) return new Response('', { status: 302, headers: { location: 'https://www.facebook.com/login.php?next=1' } });
      return new Response('', { status: 302, headers: { location: 'https://www.facebook.com/profile.php?id=1000999', 'set-cookie': 'xs=CHK; Path=/' } });
    }
    return new Response('<html><head><title>Jane Doe | Facebook</title></head></html>', { status: 200, headers: { 'content-type': 'text/html' } });
  };
  stack.fbPoster = fakeFacebook().fbPoster;
  const srv = await startServer(stack);
  try {
    const cookie = await fbCookie(srv.base);
    const call = async (method, path, body) => {
      const res = await fetch(srv.base + path, { method, headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const conn = await call('POST', '/api/fb/connect', { cookie: 'c_user=1000999; xs=abc' });
    const id = conn.body.id;

    const good = await call('POST', '/api/fb/check', { id });
    assert.equal(good.status, 200);
    assert.equal(good.body.expiredAt, null, 'a working login is not expired');
    assert.match(good.body.refreshedAt, /^\d{4}-\d{2}-\d{2}T/, 'a good check records when Facebook last answered as good');
    assert.equal(stack.store.getFacebookAccount(id).state.expiredAt, null);
    assert.equal(stack.store.getFacebookAccount(id).state.cookies.find((c) => c.name === 'xs').value, 'CHK', 'the rotated token from the check replaces the stored one');

    gone = true;
    const bad = await call('POST', '/api/fb/check', { id });
    assert.match(bad.body.expiredAt, /^\d{4}-\d{2}-\d{2}T/, 'the gone login is marked, with when');
    assert.equal(stack.store.getFacebookAccount(id).state.expiredAt, bad.body.expiredAt, 'and the mark is stored');
    const state = (await call('GET', '/api/state')).body.facebook;
    assert.equal(state.accounts[0].expired, true, 'the dashboard is told');
    assert.equal((await call('GET', '/api/fb/status')).body.accounts[0].expiredAt, bad.body.expiredAt);

    gone = false;
    const again = await call('POST', '/api/fb/check', { id });
    assert.equal(again.body.expiredAt, null, 'a good check clears an old mark');

    const noId = await call('POST', '/api/fb/check', {});
    assert.equal(noId.status, 400, 'the account has to be named');
  } finally {
    await srv.close();
  }
});

test('a route may only name a Facebook account that is connected', async () => {
  const stack = makeStack();
  stack.fetchFn = fakeFacebook().fetchFn;
  stack.store.upsertAccount({ userId: 1, phone: '+1', username: 'a', name: 'A', session: 'SESSION-A' });
  const srv = await startServer(stack);
  try {
    const cookie = await fbCookie(srv.base);
    const call = async (method, path, body) => {
      const res = await fetch(srv.base + path, { method, headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const accountId = (await call('GET', '/api/state')).body.accounts[0].id;
    const chat = (id, title) => ({ id: String(id), title });
    const payload = { accountId, name: 'News', sources: [chat(-100, 'News')], destinations: [chat(-200, 'Archive')], mode: 'forward' };

    const stranger = await call('POST', '/api/rules', { ...payload, facebookAccount: 'fb-nope' });
    assert.equal(stranger.status, 400);
    assert.match(stranger.body.error, /not connected/, 'an account that is not there is refused');

    const conn = await call('POST', '/api/fb/connect', { cookie: 'c_user=1000999; xs=abc' });
    const made = await call('POST', '/api/rules', { ...payload, facebookAccount: conn.body.id });
    assert.equal(made.status, 201);
    assert.equal(made.body.facebookAccount, conn.body.id, 'the route carries the account its posts go to');

    const off = await call('PATCH', `/api/rules/${made.body.id}`, { facebookAccount: null });
    assert.equal(off.status, 200);
    assert.equal(off.body.facebookAccount, null, 'and it can be turned back off');
  } finally {
    await srv.close();
  }
});

test('Facebook: composer defaults are stored, and a test post carries options and photos', async () => {
  const stack = makeStack();
  const fake = fakeFacebook();
  stack.fetchFn = fake.fetchFn;
  // read the uploaded files while the post is in flight — the route cleans them up before the response lands
  const snaps = [];
  const basePoster = fake.fbPoster;
  stack.fbPoster = async (text, link = null, options = {}) => {
    for (const p of options.photos ?? []) snaps.push([p, fs.readFileSync(p, 'utf8')]);
    return basePoster(text, link, options);
  };
  const srv = await startServer(stack);
  try {
    const cookie = await fbCookie(srv.base);
    const call = async (method, p, body) => {
      const res = await fetch(srv.base + p, { method, headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const conn = await call('POST', '/api/fb/connect', { cookie: 'c_user=1000999; xs=abc' });
    const id = conn.body.id;

    const needId = await call('PUT', '/api/fb/defaults', { privacy: 'friends' });
    assert.equal(needId.status, 400, 'the defaults are per account, so the account has to be named');
    assert.match(needId.body.error, /which Facebook account/);

    const bad = await call('PUT', '/api/fb/defaults', { id, privacy: 'boat' });
    assert.equal(bad.status, 400, 'an audience Facebook does not offer is refused');

    const saved = await call('PUT', '/api/fb/defaults', { id, privacy: 'friends', aiLabel: true });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body.defaults, { privacy: 'friends', aiLabel: true });
    assert.deepEqual(stack.store.getFacebookAccount(id).state.defaults, { privacy: 'friends', aiLabel: true }, 'stored with that account’s session');

    const pic = Buffer.from('a picture').toString('base64');
    const posted = await call('POST', '/api/fb/test', { text: 'with photos', privacy: 'only-me', aiLabel: false, accountId: id, photos: [{ name: 'a.jpg', base64: pic }, { name: 'b.png', base64: pic }] });
    assert.equal(posted.status, 200);
    const opts = fake.posted.at(-1).options;
    assert.equal(opts.privacy, 'only-me', 'the post overrides the stored default');
    assert.equal(opts.aiLabel, false);
    assert.equal(opts.accountId, id, 'through the account that was picked');
    assert.match(fake.posted.at(-1).link ?? '', /\/m\/[a-f0-9]{16}$/, 'the photo rides as a link card: the upload endpoint answers empty from here');
    assert.equal(opts.photos, undefined, 'so no browser run is handed files that would stall');

    const exe = await call('POST', '/api/fb/test', { text: 'exe', photos: [{ name: 'a.exe', base64: pic }] });
    assert.equal(exe.status, 400, 'a format Facebook does not take is refused');
    const many = await call('POST', '/api/fb/test', { text: 'many', photos: Array.from({ length: 5 }, (_, i) => ({ name: `p${i}.jpg`, base64: pic })) });
    assert.equal(many.status, 400, 'more photos than the composer takes is refused');
  } finally {
    await srv.close();
  }
});

test('Facebook: big videos stream to a staging file and post by id', async () => {
  const stack = makeStack();
  const fake = fakeFacebook();
  stack.fetchFn = fake.fetchFn;
  // read the staged file while the post is in flight — the route cleans it up before the response lands
  const snaps = [];
  const basePoster = fake.fbPoster;
  stack.fbPoster = async (text, link = null, options = {}) => {
    for (const p of options.photos ?? []) snaps.push([p, fs.readFileSync(p)]);
    return basePoster(text, link, options);
  };
  const srv = await startServer(stack);
  try {
    const cookie = await fbCookie(srv.base);
    const stream = async (name, buf, withCookie = true) => {
      const res = await fetch(srv.base + '/api/fb/media', {
        method: 'POST',
        headers: { ...(withCookie ? { cookie } : {}), 'content-type': 'application/octet-stream', 'x-fb-media-name': name },
        body: buf,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const call = async (method, p, body) => {
      const res = await fetch(srv.base + p, { method, headers: { cookie, 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    };

    const anon = await stream('clip.mp4', Buffer.from('x'), false);
    assert.equal(anon.status, 401, 'the stream is behind the same sign-in as everything else');

    const badExt = await stream('clip.exe', Buffer.from('x'));
    assert.equal(badExt.status, 400, 'a format Facebook does not take is refused');

    const clip = Buffer.from('video bytes'.repeat(10));
    const up = await stream('holiday clip.mp4', clip);
    assert.equal(up.status, 200);
    assert.equal(up.body.bytes, clip.length, 'the server says how much it took');
    assert.match(up.body.id, /^[\w-]+$/, 'and hands back an id the post refers to');

    const posted = await call('POST', '/api/fb/test', { text: 'with video', media: [up.body.id] });
    assert.equal(posted.status, 200);
    const opts = fake.posted.at(-1).options;
    assert.equal(opts.photos.length, 1);
    assert.equal(snaps.length, 1);
    const [p, content] = snaps[0];
    assert.ok(path.isAbsolute(p), 'the browser is handed an absolute path it can upload');
    assert.match(p, /\.mp4$/, 'the staged file keeps a video extension the composer understands');
    assert.equal(content.toString(), 'video bytes'.repeat(10), 'the stream landed on disk byte for byte');
    assert.ok(!fs.existsSync(p), 'and is consumed with the post');

    const gone = await call('POST', '/api/fb/test', { text: 'again', media: [up.body.id] });
    assert.equal(gone.status, 400, 'an id whose file is gone says so instead of posting nothing');

    const many = await call('POST', '/api/fb/test', { text: 'many', media: ['a1', 'a2', 'a3', 'a4', 'a5'] });
    assert.equal(many.status, 400, 'more media than the composer takes is refused');
  } finally {
    await srv.close();
  }
});

test('Facebook: the media stream is capped and refuses an empty body', async () => {
  const stack = makeStack();
  stack.fbMediaMaxBytes = 64;
  const srv = await startServer(stack);
  try {
    const cookie = await fbCookie(srv.base);
    const stream = async (name, buf) => {
      const res = await fetch(srv.base + '/api/fb/media', {
        method: 'POST',
        headers: { cookie, 'content-type': 'application/octet-stream', 'x-fb-media-name': name },
        body: buf,
      });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    const over = await stream('big.mp4', Buffer.alloc(100, 7));
    assert.equal(over.status, 400);
    assert.match(over.body.error, /larger than/i, 'the client hears why, not just that it failed');
    const empty = await stream('empty.mp4', Buffer.alloc(0));
    assert.equal(empty.status, 400);
    assert.match(empty.body.error, /empty/i);
  } finally {
    await srv.close();
  }
});

test('an expired Facebook login is refused at connect, not saved', async () => {
  const stack = makeStack();
  stack.fetchFn = async (href) => {
    const url = String(href);
    if (url === 'https://www.facebook.com/me') return new Response('', { status: 302, headers: { location: 'https://www.facebook.com/login.php?next=1' } });
    return new Response('', { status: 200 });
  };
  const srv = await startServer(stack);
  try {
    const cookie = await fbCookie(srv.base);
    const res = await fetch(srv.base + '/api/fb/connect', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ cookie: 'c_user=1; xs=2' }) });
    assert.equal(res.status, 409);
    assert.equal(stack.store.getFacebookAccounts().length, 0, 'nothing was saved');
  } finally {
    await srv.close();
  }
});

test('the Facebook cookies are encrypted at rest, not written in the clear', async () => {
  const stack = makeStack();
  stack.fetchFn = async (href) => {
    const url = String(href);
    if (url === 'https://www.facebook.com/me') return new Response('', { status: 302, headers: { location: 'https://www.facebook.com/profile.php?id=555' } });
    return new Response('{"fb_dtsg":"T"}', { status: 200, headers: { 'content-type': 'application/json' } });
  };
  const srv = await startServer(stack);
  try {
    const cookie = await fbCookie(srv.base);
    await fetch(srv.base + '/api/fb/connect', { method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: JSON.stringify({ cookie: 'c_user=555; xs=SECRETVALUExyz' }) });
    assert.equal(stack.store.getFacebookAccounts()[0].state.userId, '555', 'reads back decrypted');
    const raw = fs.readFileSync(stack.config.storeFile, 'utf8');
    assert.ok(!raw.includes('SECRETVALUExyz'), 'the cookie value is not in the file in the clear');
    assert.ok(raw.includes('"facebookAccounts"'), 'the slot is there');
  } finally {
    await srv.close();
  }
});
