import assert from 'node:assert/strict';
import net from 'node:net';
import { describe, test } from 'node:test';
import { DevPortal, PortalError, describeDiag, diagnose, parseAppsPage } from '../src/devportal.js';
import { APP, BAD_PHONE, CREATE_FIELDS, PASSWORD, RATE_LIMITED_PHONE, createFormHtml, existingAppHtml, startFakePortal } from './fakeportal.js';

const PHONE = '+14155550123';

/** A port nothing listens on (not "port 1": fetch() refuses that as a blocked port before connecting). */
async function closedPort() {
  const srv = net.createServer();
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  await new Promise((r) => srv.close(r));
  return port;
}
const INFO = { title: 'Telegram Auto-Forward', shortName: 'tgautofwdabc12', description: 'x' };

async function withPortal(mode, fn, portalOpts = {}) {
  const fake = await startFakePortal({ mode });
  try {
    return await fn(fake, new DevPortal({ baseUrl: fake.base, ...portalOpts }));
  } finally {
    await fake.close();
  }
}
const kindOf = async (promise) => {
  try {
    await promise;
  } catch (e) {
    assert.ok(e instanceof PortalError, `expected a PortalError, got ${e}`);
    return e.kind;
  }
  return 'no error';
};

describe('parseAppsPage', () => {
  test('reads the credentials from the 2026 page: id in a copy button, hash in a spoiler\'s data-value', () => {
    const html = existingAppHtml(APP, 'new');
    assert.match(html, /data-copy="1234567"/);
    assert.match(html, /data-value="0123456789abcdef0123456789abcdef"/);
    assert.ok(!/>\s*0123456789abcdef0123456789abcdef\s*</.test(html), 'the hash is NOT visible as text on this page — the old parser found nothing');
    assert.deepEqual(parseAppsPage(html), { kind: 'credentials', ...APP });
  });

  test('still reads the older page (label for=, value as text)', () => {
    assert.deepEqual(parseAppsPage(existingAppHtml(APP, 'old')), { kind: 'credentials', ...APP });
  });

  test('intro text that mentions "api_id" / "api_hash" (even next to look-alike values) is not mistaken for the fields', () => {
    const decoys = `<p>Your api_id <i data-value="99999999"></i> and api_hash <i data-value="${'d'.repeat(32)}"></i> are used by libraries.</p>`;
    assert.deepEqual(parseAppsPage(decoys + existingAppHtml(APP, 'new')), { kind: 'credentials', ...APP });
    assert.equal(parseAppsPage(decoys), null, 'intro text alone is not a page with credentials');
  });

  test('the id can be data-value too, or plain text', () => {
    const hash = `<div>App api_hash</div><span data-value="${APP.apiHash}"></span>`;
    assert.equal(parseAppsPage(`<div>App api_id</div><button data-value="424242"></button>${hash}`).apiId, 424242);
    assert.equal(parseAppsPage(`<div>App api_id</div><b> 424243 </b>${hash}`).apiId, 424243);
  });

  test('tolerates whitespace, an upper-case hash, and slightly different markup', () => {
    const html = `<label for="app_id">App api_id:</label>\n<div>\n  <span class="x">\n   <strong> 7654321 </strong></span></div>
      <label for="app_hash">App api_hash:</label><div><span class="x">
        ${APP.apiHash.toUpperCase()}
      </span></div>`;
    assert.deepEqual(parseAppsPage(html), { kind: 'credentials', apiId: 7654321, apiHash: APP.apiHash });
  });

  test('the create form: ALL hidden fields are collected, in either attribute order, entities unescaped, visible inputs ignored', () => {
    for (const style of ['new', 'new-reversed']) {
      assert.deepEqual(parseAppsPage(createFormHtml(CREATE_FIELDS, style)), { kind: 'create', fields: CREATE_FIELDS }, style);
    }
  });

  test('the older create form is a lone hidden "hash" input', () => {
    for (const style of ['old', 'old-reversed']) {
      assert.deepEqual(parseAppsPage(createFormHtml({ hash: 'abc123' }, style)), { kind: 'create', fields: { hash: 'abc123' } }, style);
    }
  });

  test('anything else is "not understood", never a guess', () => {
    for (const html of ['', null, undefined, '<html><body>Login</body></html>', `<p>${APP.apiHash}</p>`, '<label>App api_id:</label><strong>12</strong>']) {
      assert.equal(parseAppsPage(html), null, String(html).slice(0, 40));
    }
  });
});

describe('DevPortal against a fake my.telegram.org', () => {
  test('existing app (2026 page): sign in with the Telegram-sent code and read the credentials', () =>
    withPortal('ok', async (fake, portal) => {
      await portal.sendCode(PHONE);
      await portal.verify(PASSWORD);
      assert.deepEqual(await portal.credentials(INFO), { ...APP, created: false });

      const [send, login, apps] = fake.requests;
      assert.deepEqual([send.path, login.path, apps.path], ['/auth/send_password', '/auth/login', '/apps'], 'no extra requests: the phone goes straight to send_password');
      assert.equal(send.form.phone, PHONE, 'the "+" survives form encoding');
      assert.equal(login.form.password, PASSWORD);
      assert.equal(login.form.random_hash, 'RH123');
      assert.equal(login.form.remember, '0');
    }));

  test('cookies are carried from step to step (session cookie, then login cookie)', () =>
    withPortal('ok', async (fake, portal) => {
      await portal.sendCode(PHONE);
      await portal.verify(PASSWORD);
      await portal.credentials(INFO);
      const byPath = Object.fromEntries(fake.requests.map((r) => [r.path, r.cookie]));
      assert.equal(byPath['/auth/send_password'], '', 'nothing to send yet');
      assert.match(byPath['/auth/login'], /stel_ssid=SSID1/, 'the cookie from the send_password response is carried to the login');
      assert.match(byPath['/apps'], /stel_token=TOK1/);
      assert.ok(!byPath['/apps'].includes('stel_dt='), 'a cookie the server expired (Max-Age=0) is dropped');
    }));

  test('requests identify themselves honestly and send only what the plain form post needs', () =>
    withPortal('ok', async (fake, portal) => {
      await portal.sendCode(PHONE);
      const post = fake.requests.find((r) => r.path === '/auth/send_password');
      assert.match(post.ua, /TelegramAutoForward/);
      assert.equal(post.contentType, 'application/x-www-form-urlencoded');
      assert.deepEqual([post.origin, post.referer, post.xhr], [undefined, undefined, undefined], 'no browser-impersonating extras');
    }));

  test('existing app (older page) works too', () =>
    withPortal('old-site', async (_, portal) => {
      await portal.sendCode(PHONE);
      await portal.verify(PASSWORD);
      assert.deepEqual(await portal.credentials(INFO), { ...APP, created: false });
    }));

  test('no app yet (2026 form): registers one, sending back EVERY hidden field, and reads it back', () =>
    withPortal('no-app', async (fake, portal) => {
      await portal.sendCode(PHONE);
      await portal.verify(PASSWORD);
      assert.deepEqual(await portal.credentials(INFO), { ...APP, created: true });
      const create = fake.requests.find((r) => r.path === '/apps/create');
      assert.deepEqual(create.form, { ...CREATE_FIELDS, app_title: INFO.title, app_shortname: INFO.shortName, app_url: '', app_platform: 'other', app_desc: 'x' });
      assert.ok(!('not_hidden' in create.form), 'visible inputs are not echoed');
    }));

  test('no app yet (older form): just the hash', () =>
    withPortal('old-no-app', async (fake, portal) => {
      await portal.sendCode(PHONE);
      await portal.verify(PASSWORD);
      assert.equal((await portal.credentials(INFO)).created, true);
      assert.equal(fake.requests.find((r) => r.path === '/apps/create').form.hash, CREATE_FIELDS.hash);
    }));

  test('works with the create form\'s attributes in another order, and when create redirects', async () => {
    await withPortal('no-app-reversed', async (_, portal) => {
      await portal.sendCode(PHONE);
      await portal.verify(PASSWORD);
      assert.equal((await portal.credentials(INFO)).created, true);
    });
    await withPortal('create-redirect', async (_, portal) => {
      await portal.sendCode(PHONE);
      await portal.verify(PASSWORD);
      assert.equal((await portal.credentials(INFO)).created, true);
    });
  });

  test('sending an invalid app short name is refused by the portal and reported as such', () =>
    withPortal('no-app', async (_, portal) => {
      await portal.sendCode(PHONE);
      await portal.verify(PASSWORD);
      assert.equal(await kindOf(portal.credentials({ ...INFO, shortName: 'no!' })), 'refused');
    }));

  test('each failure maps to a distinct kind', async () => {
    await withPortal('ok', async (_, portal) => assert.equal(await kindOf(portal.sendCode(RATE_LIMITED_PHONE)), 'rate-limit'));
    await withPortal('ok', async (_, portal) => assert.equal(await kindOf(portal.sendCode(BAD_PHONE)), 'bad-phone'));
    await withPortal('forbidden', async (_, portal) => assert.equal(await kindOf(portal.sendCode(PHONE)), 'blocked'));
    await withPortal('ok', async (_, portal) => {
      await portal.sendCode(PHONE);
      assert.equal(await kindOf(portal.verify('wrong-password')), 'bad-code');
    });
    await withPortal('html-login', async (_, portal) => {
      await portal.sendCode(PHONE);
      assert.equal(await kindOf(portal.verify('wrong-password')), 'unexpected', 'an HTML page is the site changing, not a typo');
    });
    await withPortal('create-error', async (_, portal) => {
      await portal.sendCode(PHONE);
      await portal.verify(PASSWORD);
      assert.equal(await kindOf(portal.credentials(INFO)), 'refused');
    });
    await withPortal('weird-apps', async (_, portal) => {
      await portal.sendCode(PHONE);
      await portal.verify(PASSWORD);
      assert.equal(await kindOf(portal.credentials(INFO)), 'unexpected');
    });
  });

  test('verify() before sendCode() is a programming error, not a network call', async () => {
    const portal = new DevPortal({ baseUrl: 'http://127.0.0.1:1' });
    assert.equal(await kindOf(portal.verify('x')), 'unexpected');
  });

  test('network problems and timeouts are "network", not a crash', async () => {
    assert.equal(await kindOf(new DevPortal({ baseUrl: `http://127.0.0.1:${await closedPort()}` }).sendCode(PHONE)), 'network');
    await withPortal('hang', async (_, portal) => assert.equal(await kindOf(portal.sendCode(PHONE)), 'network'), { timeoutMs: 150 });
  });

  test('error messages never contain page content or the credentials', async () => {
    await withPortal('weird-apps', async (_, portal) => {
      await portal.sendCode(PHONE);
      await portal.verify(PASSWORD);
      const e = await portal.credentials(INFO).catch((x) => x);
      assert.ok(!e.message.includes(APP.apiHash) && !e.message.includes('Something new'));
    });
  });
});

describe('parseAppsPage: other ways the page may be laid out', () => {
  test('finds the values by the labels\' for= attribute even if the label text changes', () => {
    const html = `<label for="app_id" class="x">Your application identifier</label><div><span class="form-control input-xlarge"><strong>4455667</strong></span></div>
                  <label for="app_hash" class="x">Secret</label><div><span class="form-control input-xlarge">${APP.apiHash}</span></div>`;
    assert.deepEqual(parseAppsPage(html), { kind: 'credentials', apiId: 4455667, apiHash: APP.apiHash });
  });

  test('falls back to the page\'s value fields: an all-digit one is the id, a 32-hex one the hash', () => {
    const html = `<h2>App configuration</h2><span class="form-control input-xlarge uneditable-input"><strong>987654</strong></span>
                  <span class="form-control input-xlarge uneditable-input">${APP.apiHash}</span><span class="form-control input-xlarge">something else</span>`;
    assert.deepEqual(parseAppsPage(html), { kind: 'credentials', apiId: 987654, apiHash: APP.apiHash });
  });

  test('an id without a hash (or the reverse) is not a result', () => {
    assert.equal(parseAppsPage('<span class="input-xlarge">123456</span>'), null);
    assert.equal(parseAppsPage(`<span class="input-xlarge">${APP.apiHash}</span>`), null);
  });
});

describe('diagnostics: say what came back, never a secret', () => {
  test('a changed sign-in step is described by step, status, type, title and a scrubbed snippet', () =>
    withPortal('html-send', async (_, portal) => {
      const e = await portal.sendCode(PHONE).catch((x) => x);
      assert.equal(e.kind, 'unexpected');
      assert.deepEqual({ step: e.diag.step, status: e.diag.status, contentType: e.diag.contentType, title: e.diag.title }, { step: 'send-code', status: 200, contentType: 'text/html', title: 'Telegram Web' });
      assert.match(e.diag.snippet, /Something changed/);
      assert.ok(!e.diag.snippet.includes('aaaaaaaaaaaaaaaaaaaa'), 'long token-like strings are removed');
      const line = describeDiag(e.diag);
      assert.match(line, /while asking for the login code · HTTP 200 · text\/html · page “Telegram Web” · it said “/);
    }));

  test('hashes and random_hash values are scrubbed from quoted bodies', () => {
    const d = diagnose('send-code', { status: 200, contentType: 'application/json', text: `{"random_hash":"abcdefghijklmnopqrstuvwxyz0123","x":"${APP.apiHash}"}` });
    assert.ok(!d.snippet.includes('abcdefghij') && !d.snippet.includes(APP.apiHash));
    assert.match(d.snippet, /\[redacted\]/);
  });

  test('a signed-in page is described only by its structure: nothing of its content, no snippet', () =>
    withPortal('weird-apps', async (_, portal) => {
      await portal.sendCode(PHONE);
      await portal.verify(PASSWORD);
      const e = await portal.credentials(INFO).catch((x) => x);
      assert.equal(e.diag.step, 'apps');
      assert.ok(!('snippet' in e.diag));
      assert.deepEqual(e.diag.markers, { appIdLabel: false, createForm: false, dataValues: 0, signInForm: false });
      assert.ok(!JSON.stringify(e.diag).includes('Something new'));
      assert.match(describeDiag(e.diag), /page has: none of the expected parts/);
    }));

  test('markers tell a "not signed in" page from an unreadable apps page', () => {
    const d = diagnose('apps', { status: 200, contentType: 'text/html', text: '<title>Login</title><form action="/auth/send_password"><input name="phone"></form>' });
    assert.equal(d.title, 'Login');
    assert.equal(d.markers.signInForm, true);
    assert.match(describeDiag(d), /sign-in form/);
  });

  test('a wrong code is a "bad-code" with the site\'s own wording in the details', () =>
    withPortal('ok', async (_, portal) => {
      await portal.sendCode(PHONE);
      const e = await portal.verify('nope').catch((x) => x);
      assert.equal(e.kind, 'bad-code');
      assert.match(describeDiag(e.diag), /while signing in · HTTP 200 .*Invalid confirmation code!/);
    }));

  test('network problems carry the system error code', async () => {
    const e = await new DevPortal({ baseUrl: `http://127.0.0.1:${await closedPort()}` }).sendCode(PHONE).catch((x) => x);
    assert.equal(e.diag.step, 'network');
    assert.match(describeDiag(e.diag), /ECONNREFUSED/);
  });
});

describe('newer deployments: errors as non-2xx JSON', () => {
  test('rate limit, wrong code and bad phone are still told apart', async () => {
    await withPortal('json-errors', async (_, portal) => assert.equal(await kindOf(portal.sendCode(RATE_LIMITED_PHONE)), 'rate-limit'));
    await withPortal('json-errors', async (_, portal) => assert.equal(await kindOf(portal.sendCode(BAD_PHONE)), 'bad-phone'));
    await withPortal('json-errors', async (_, portal) => {
      await portal.sendCode(PHONE);
      const e = await portal.verify('nope').catch((x) => x);
      assert.equal(e.kind, 'bad-code');
      assert.equal(e.diag.status, 400);
      assert.match(e.diag.snippet, /Invalid confirmation code!/);
    });
  });
});
