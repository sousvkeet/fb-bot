import assert from 'node:assert/strict';
import fs from 'node:fs';
import { describe, test } from 'node:test';
import { ApiSetup, extractLoginCode } from '../src/apisetup.js';
import { apiConfigured } from '../src/config.js';
import { PortalError, diagnose } from '../src/devportal.js';
import { HttpError } from '../src/errors.js';
import { ValidationError } from '../src/rules.js';
import { DASH_LOGIN, quiet, makeStack, startServer, waitFor } from './helpers.js';

const NO_ENV_CREDS = { TELEGRAM_API_ID: '', TELEGRAM_API_HASH: '' };
const HASH = 'f'.repeat(32);

/** A scripted stand-in for DevPortal. */
function portal(script = {}) {
  const p = {
    calls: [],
    async sendCode(phone) {
      p.calls.push(['sendCode', phone]);
      if (script.sendError) throw script.sendError;
    },
    async verify(code) {
      p.calls.push(['verify', code]);
      if (script.gate) await script.gate;
      const err = script.verifyErrors?.shift();
      if (err) throw err;
    },
    async credentials(info) {
      p.calls.push(['credentials', info]);
      if (script.credError) throw script.credError;
      return { apiId: 111222, apiHash: HASH, created: script.created ?? false };
    },
  };
  return p;
}

function setup(script, env = NO_ENV_CREDS, opts = {}) {
  const stack = makeStack({ env });
  const p = portal(script);
  const api = new ApiSetup({ config: stack.config, store: stack.store, portalFactory: () => p, log: quiet, ...opts });
  return { ...stack, api, p };
}
const status = (api, id) => api.getAttempt(id).status;
const until = (api, id, s) => waitFor(() => status(api, id) === s);
const run = async (api, phone = '+1 415 555 0123', code = 'Pa55word99') => {
  const a = api.begin(phone);
  await until(api, a.id, 'awaiting_code');
  api.submitCode(a.id, code);
  return a.id;
};

describe('automatic setup flow', () => {
  test('phone → password → credentials saved, applied, and never exposed', async () => {
    const { api, p, config, store, manager } = setup({ created: true });
    assert.equal(apiConfigured(config), false);

    const a = api.begin('+1 415 555 0123');
    assert.equal(a.status, 'sending');
    assert.equal(a.phone, '+14155550123');
    await until(api, a.id, 'awaiting_code');
    assert.equal(api.submitCode(a.id, 'Pa55word99').status, 'working');
    await until(api, a.id, 'success');

    assert.equal(apiConfigured(config), true, 'logins work without restarting');
    assert.equal(config.apiSource, 'saved');
    assert.equal(config.apiId, 111222);
    const saved = store.getApiCredentials();
    assert.deepEqual({ apiId: saved.apiId, apiHash: saved.apiHash }, { apiId: 111222, apiHash: HASH });

    const info = p.calls.find((c) => c[0] === 'credentials')[1];
    assert.equal(info.title, 'Telegram Auto-Forward');
    assert.match(info.shortName, /^tgautofwd[0-9a-f]{10}$/, 'valid short name: letters/digits, 5-32 chars');

    const view = api.getAttempt(a.id);
    assert.deepEqual(Object.keys(view).sort(), ['created', 'detail', 'error', 'id', 'phone', 'status']);
    assert.equal(view.created, true);
    assert.ok(!JSON.stringify(view).includes(HASH), 'the hash is never sent to the browser');
    assert.ok(!fs.readFileSync(config.storeFile, 'utf8').includes(HASH), 'and is not on disk in plain text');

    const q = manager.beginQr(); // before this, login attempts were refused with 503
    assert.ok(q.id);
    manager.cancel(q.id);
  });

  test('a wrong password can be retried; three wrong ones end the attempt', async () => {
    const bad = () => new PortalError('x', 'bad-code');
    const { api } = setup({ verifyErrors: [bad()] });
    const id = await run(api, undefined, 'wrongwrong');
    await waitFor(() => api.getAttempt(id).error);
    assert.equal(status(api, id), 'awaiting_code');
    assert.match(api.getAttempt(id).error, /login code is wrong/);
    api.submitCode(id, 'Pa55word99');
    await until(api, id, 'success');

    const s2 = setup({ verifyErrors: [bad(), bad(), bad()] });
    const id2 = await run(s2.api);
    for (let i = 0; i < 2; i++) {
      await waitFor(() => status(s2.api, id2) === 'awaiting_code' && s2.api.getAttempt(id2).error);
      s2.api.submitCode(id2, 'again1234');
    }
    await until(s2.api, id2, 'error');
    assert.equal(apiConfigured(s2.config), false);
  });

  test('every portal failure becomes a plain-language message that says what to do', async () => {
    const cases = { 'rate-limit': /pause/, 'bad-phone': /international format/, blocked: /blocked/, network: /internet connection/, refused: /refused/, unexpected: /manually/ };
    for (const [kind, re] of Object.entries(cases)) {
      const { api } = setup({ sendError: new PortalError('technical detail', kind) });
      const a = api.begin('+14155550123');
      await until(api, a.id, 'error');
      assert.match(api.getAttempt(a.id).error, re, kind);
      assert.ok(!api.getAttempt(a.id).error.includes('technical detail'));
    }
    const { api } = setup({ sendError: new TypeError('a bug') });
    const a = api.begin('+14155550123');
    await until(api, a.id, 'error');
    assert.match(api.getAttempt(a.id).error, /manually/);
  });

  test('a failure after sign-in (e.g. app creation refused) is reported and saves nothing', async () => {
    const { api, config, store } = setup({ credError: new PortalError('nope', 'refused') });
    const id = await run(api);
    await until(api, id, 'error');
    assert.equal(apiConfigured(config), false);
    assert.equal(store.getApiCredentials(), null);
  });

  test('validates the phone number and the password', async () => {
    const { api } = setup();
    assert.throws(() => api.begin('hello'), ValidationError);
    const a = api.begin('+14155550123');
    assert.throws(() => api.submitCode(a.id, 'x'), (e) => e instanceof HttpError && e.status === 409, 'not waiting for it yet');
    await until(api, a.id, 'awaiting_code');
    assert.throws(() => api.submitCode(a.id, 'no spaces allowed'), ValidationError);
    assert.throws(() => api.submitCode(a.id, 'abc'), ValidationError);
    assert.doesNotThrow(() => api.submitCode(a.id, 'Ab-12_cd34'), 'letters, digits, - and _ are fine');
  });

  test('only one attempt runs at a time: a new start cancels the old one', async () => {
    const { api } = setup();
    const first = api.begin('+14155550123');
    await until(api, first.id, 'awaiting_code');
    const second = api.begin('+14155550123');
    assert.equal(status(api, first.id), 'cancelled');
    await until(api, second.id, 'awaiting_code');
  });

  test('attempts expire, and can be cancelled', async () => {
    const { api } = setup({}, NO_ENV_CREDS, { ttlMs: 40 });
    const a = api.begin('+14155550123');
    await until(api, a.id, 'expired');
    assert.match(api.getAttempt(a.id).error, /expired/);

    const s = setup();
    const c = s.api.begin('+14155550123');
    s.api.cancel(c.id);
    assert.throws(() => s.api.getAttempt(c.id), (e) => e instanceof HttpError && e.status === 404);
  });

  test('a cancel while the portal is working never applies credentials', async () => {
    let release;
    const { api, config } = setup({ gate: new Promise((r) => (release = r)) });
    const id = await run(api);
    await until(api, id, 'working');
    api.cancel(id);
    release();
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(apiConfigured(config), false);
  });

  test('limits how often Telegram is asked to send a password: 5 per hour', () => {
    let t = 1_000_000;
    const { api } = setup({}, NO_ENV_CREDS, { now: () => t, maxStartsPerHour: 5 });
    for (let i = 0; i < 5; i++) api.begin('+14155550123');
    assert.throws(() => api.begin('+14155550123'), (e) => e instanceof HttpError && e.status === 429);
    t += 3_600_001;
    assert.doesNotThrow(() => api.begin('+14155550123'));
  });
});

describe('login code input', () => {
  const MESSAGE = 'Web login code. Dear Alice, we received a request from your account to log in on my.telegram.org. This is your login code:\nAbCd1234xYz9\n\nDo not give this code to anyone, even if they say they are from Telegram!';

  test('extractLoginCode takes the bare code or the whole message, single- or multi-line', () => {
    assert.equal(extractLoginCode('AbCd1234xYz9'), 'AbCd1234xYz9');
    assert.equal(extractLoginCode('  AbCd1234xYz9\n'), 'AbCd1234xYz9');
    assert.equal(extractLoginCode(MESSAGE), 'AbCd1234xYz9');
    assert.equal(extractLoginCode(MESSAGE.replace(/\n+/g, ' ')), 'AbCd1234xYz9', 'a browser input flattens a pasted message to one line');
    assert.equal(extractLoginCode('Web login code. Dear Alice, hello'), null, 'the greeting is not mistaken for the code');
    for (const bad of ['', 'abc', 'two words', null, undefined]) assert.equal(extractLoginCode(bad), null, String(bad));
  });

  test('a pasted message reaches the portal as just the code', async () => {
    const { api, p } = setup();
    const a = api.begin('+14155550123');
    await until(api, a.id, 'awaiting_code');
    api.submitCode(a.id, MESSAGE.replace(/\n+/g, ' '));
    await until(api, a.id, 'success');
    assert.deepEqual(p.calls.find((c) => c[0] === 'verify'), ['verify', 'AbCd1234xYz9']);
  });
});

describe('failure details', () => {
  const diag = diagnose('send-code', { status: 200, contentType: 'text/html', text: '<html><head><title>Maintenance</title></head><body>Back soon</body></html>' });

  test('what the portal answered is passed on (without secrets) so the operator can report or fix it', async () => {
    const { api } = setup({ sendError: new PortalError('x', 'unexpected', diag) });
    const a = api.begin('+14155550123');
    await until(api, a.id, 'error');
    const view = api.getAttempt(a.id);
    assert.match(view.detail, /while asking for the login code · HTTP 200 · text\/html · page “Maintenance” · it said “Back soon”/);
    assert.match(view.error, /manually/, 'the plain-language message is unchanged');
  });

  test('errors that are not the portal\'s have no details; the log gets the structured diagnostics', async () => {
    const warnings = [];
    const stack = setup({ sendError: new PortalError('x', 'unexpected', diag) }, NO_ENV_CREDS, { log: { ...quiet, warn: (...a) => warnings.push(a) } });
    const a = stack.api.begin('+14155550123');
    await until(stack.api, a.id, 'error');
    assert.equal(warnings[0][1].diag.title, 'Maintenance');

    const { api } = setup({ sendError: new TypeError('a bug') });
    const b = api.begin('+14155550123');
    await until(api, b.id, 'error');
    assert.equal(api.getAttempt(b.id).detail, null);
  });

  test('a wrong code keeps the attempt open and shows what the site said', async () => {
    const { api } = setup({ verifyErrors: [new PortalError('x', 'bad-code', diagnose('login', { status: 200, contentType: 'text/html', text: 'Invalid confirmation code!' }))] });
    const id = await run(api, undefined, 'wrongwrong');
    await waitFor(() => api.getAttempt(id).error);
    assert.match(api.getAttempt(id).detail, /Invalid confirmation code!/);
    assert.equal(status(api, id), 'awaiting_code');
  });
});

describe('who may use it', () => {
  test('refused when the credentials come from the environment', () => {
    const { api } = setup({}, { TELEGRAM_API_ID: '12345', TELEGRAM_API_HASH: 'a1'.repeat(16) });
    assert.throws(() => api.begin('+14155550123'), (e) => e instanceof HttpError && e.status === 409 && /\.env/.test(e.message));
    assert.throws(() => api.setManual({ apiId: 1, apiHash: HASH }), HttpError);
    assert.deepEqual(api.status(), { configured: true, source: 'env' });
  });

  test('refused while accounts are connected with the current credentials; fine again once they are gone', async () => {
    const { api, store } = setup();
    api.setManual({ apiId: 5, apiHash: HASH });
    const acc = store.upsertAccount({ userId: 1, phone: '+1', username: 'u', name: 'U', session: 'S' });
    assert.throws(() => api.begin('+14155550123'), (e) => e instanceof HttpError && e.status === 409 && /already connected/.test(e.message));
    assert.throws(() => api.setManual({ apiId: 6, apiHash: HASH }), HttpError);
    store.removeAccount(acc.id);
    assert.doesNotThrow(() => api.begin('+14155550123'));
  });

  test('allowed to replace saved credentials when no account depends on them', () => {
    const { api, config } = setup();
    api.setManual({ apiId: 5, apiHash: HASH });
    api.setManual({ apiId: 6, apiHash: 'e'.repeat(32) });
    assert.equal(config.apiId, 6);
  });
});

describe('manual fallback', () => {
  test('stores and applies values typed in, validating both', () => {
    const { api, config, store } = setup();
    assert.deepEqual(api.setManual({ apiId: ' 24680 ', apiHash: HASH.toUpperCase() }), { configured: true, source: 'saved' });
    assert.equal(config.apiId, 24680);
    assert.equal(config.apiHash, HASH, 'normalised to lower case');
    assert.equal(store.getApiCredentials().apiId, 24680);
  });

  test('rejects malformed values and saves nothing', () => {
    const { api, config, store } = setup();
    for (const bad of [{ apiId: 'abc', apiHash: HASH }, { apiId: '', apiHash: HASH }, { apiId: '123', apiHash: 'short' }, { apiId: '123', apiHash: 'z'.repeat(32) }, {}]) {
      assert.throws(() => api.setManual(bad), ValidationError, JSON.stringify(bad));
    }
    assert.equal(apiConfigured(config), false);
    assert.equal(store.getApiCredentials(), null);
  });
});

describe('HTTP routes', () => {
  async function withServer(env, fn, script) {
    const stack = makeStack({ env });
    stack.apiSetup.portalFactory = () => portal(script);
    const srv = await startServer(stack);
    const login = await fetch(`${srv.base}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(DASH_LOGIN) });
    const cookie = login.headers.get('set-cookie').split(';')[0];
    const call = async (method, path, body, headers = {}) => {
      const res = await fetch(srv.base + path, { method, headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), Cookie: cookie, ...headers }, body: body ? JSON.stringify(body) : undefined });
      return { status: res.status, body: await res.json().catch(() => null) };
    };
    try {
      return await fn({ call, srv, stack, cookie });
    } finally {
      await srv.close();
    }
  }

  test('the whole flow over HTTP; afterwards the state shows the credentials are saved, and logins work', () =>
    withServer(NO_ENV_CREDS, async ({ call, stack }) => {
      let state = (await call('GET', '/api/state')).body;
      assert.deepEqual(state.setup, { apiConfigured: false, apiSource: null });
      assert.equal((await call('POST', '/api/login/qr')).status, 503, 'logins are refused until the setup is done');

      const start = await call('POST', '/api/setup/api', { phone: '+1 415 555 0123' });
      assert.equal(start.status, 201);
      const id = start.body.id;
      await waitFor(async () => (await call('GET', `/api/setup/api/${id}`)).body.status === 'awaiting_code');
      assert.equal((await call('POST', `/api/setup/api/${id}/code`, { code: 'no spaces' })).status, 400);
      assert.equal((await call('POST', `/api/setup/api/${id}/code`, { code: 'Pa55word99' })).status, 200);
      const done = await waitFor(async () => {
        const r = (await call('GET', `/api/setup/api/${id}`)).body;
        return r.status === 'success' && r;
      });
      assert.equal(done.error, null);

      state = (await call('GET', '/api/state')).body;
      assert.deepEqual(state.setup, { apiConfigured: true, apiSource: 'saved' });
      assert.ok(!JSON.stringify([done, state]).includes(HASH), 'the hash never reaches the browser');
      const qr = await call('POST', '/api/login/qr');
      assert.equal(qr.status, 201);
      stack.manager.cancel(qr.body.id);
    }));

  test('every route needs the dashboard token and refuses cross-origin writes', () =>
    withServer(NO_ENV_CREDS, async ({ srv, call }) => {
      for (const [method, path] of [['POST', '/api/setup/api'], ['GET', '/api/setup/api/x'], ['POST', '/api/setup/api/x/code'], ['DELETE', '/api/setup/api/x'], ['POST', '/api/setup/api/manual']]) {
        const res = await fetch(srv.base + path, { method, headers: { 'Content-Type': 'application/json' }, body: method === 'POST' ? '{}' : undefined });
        assert.equal(res.status, 401, `${method} ${path}`);
      }
      assert.equal((await call('POST', '/api/setup/api', { phone: '+14155550123' }, { Origin: 'https://evil.example' })).status, 403);
      assert.equal((await call('POST', '/api/setup/api/manual', { apiId: 1, apiHash: HASH }, { Origin: 'https://evil.example' })).status, 403);
    }));

  test('input errors are 400s with a message; unknown attempts are 404s', () =>
    withServer(NO_ENV_CREDS, async ({ call }) => {
      assert.equal((await call('POST', '/api/setup/api', { phone: 'abc' })).status, 400);
      assert.equal((await call('GET', '/api/setup/api/does-not-exist')).status, 404);
      const m = await call('POST', '/api/setup/api/manual', { apiId: 'x', apiHash: 'short' });
      assert.equal(m.status, 400);
      assert.match(m.body.error, /app ID/);
    }));

  test('manual fallback over HTTP', () =>
    withServer(NO_ENV_CREDS, async ({ call }) => {
      const ok = await call('POST', '/api/setup/api/manual', { apiId: '24680', apiHash: HASH });
      assert.equal(ok.status, 200);
      assert.deepEqual(ok.body, { configured: true, source: 'saved' });
      assert.deepEqual((await call('GET', '/api/state')).body.setup, { apiConfigured: true, apiSource: 'saved' });
    }));

  test('credentials from the environment: the dashboard setup answers 409 and says why', () =>
    withServer({ TELEGRAM_API_ID: '12345', TELEGRAM_API_HASH: 'a1'.repeat(16) }, async ({ call }) => {
      assert.deepEqual((await call('GET', '/api/state')).body.setup, { apiConfigured: true, apiSource: 'env' });
      const r = await call('POST', '/api/setup/api', { phone: '+14155550123' });
      assert.equal(r.status, 409);
      assert.match(r.body.error, /\.env/);
    }));
});
