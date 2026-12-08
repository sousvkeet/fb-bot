import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { describe, test } from 'node:test';
import { createBackup, listBackups } from '../src/backup.js';
import { ConfigError, loadConfig, resolveConfig } from '../src/config.js';
import { makeCipher } from '../src/crypto.js';
import { LockError, acquireLock } from '../src/lock.js';
import { createLogger } from '../src/logger.js';
import { Store, StoreError } from '../src/store.js';
import { applyValues, runSetup } from '../scripts/setup.js';
import { runCheck } from '../scripts/check.js';
import { DASH_LOGIN, makeStack, startServer, tmpDir } from './helpers.js';

const STRONG_SECRET = 's3cr3t-'.repeat(6);
const API = { TELEGRAM_API_ID: '12345', TELEGRAM_API_HASH: 'a1'.repeat(16) };
const prodEnv = (extra = {}) => ({ NODE_ENV: 'production', SESSION_SECRET: STRONG_SECRET, DASHBOARD_USER: 'prod-user', DASHBOARD_PASSWORD: 'prod-dashboard-password', ...API, ...extra });
const resolve = (env = {}, extra = {}) => resolveConfig({ skipEnvFile: true, dataDir: tmpDir(), env, ...extra });
const errorsOf = (env, extra) => resolve(env, extra).errors;

// ---- configuration --------------------------------------------------------------------------------

describe('configuration', () => {
  test('a valid production configuration has no errors and uses JSON logs', () => {
    const { config, errors, warnings } = resolve(prodEnv());
    assert.deepEqual(errors, []);
    assert.deepEqual(warnings, []);
    assert.equal(config.production, true);
    assert.equal(config.logFormat, 'json');
    assert.equal(config.adminToken, undefined, 'the API token is not configuration — the sign-in creates it');
  });

  test('production refuses to run without secrets — and generates nothing', () => {
    const dir = tmpDir();
    const { errors } = resolveConfig({ skipEnvFile: true, dataDir: dir, env: { NODE_ENV: 'production' } });
    assert.ok(errors.some((e) => /SESSION_SECRET is required/.test(e)));
    assert.deepEqual(fs.readdirSync(dir), [], 'no .secret / .admin-token written in production');
  });

  test('Telegram app credentials are optional in the environment (the dashboard sets them up), but never half-set', () => {
    const none = resolve(prodEnv({ TELEGRAM_API_ID: undefined, TELEGRAM_API_HASH: undefined }));
    assert.deepEqual(none.errors, []);
    assert.equal(none.config.apiSource, null);
    assert.equal(resolve(prodEnv()).config.apiSource, 'env');
    assert.ok(errorsOf(prodEnv({ TELEGRAM_API_HASH: undefined })).some((e) => /both TELEGRAM_API_ID and TELEGRAM_API_HASH, or neither/.test(e)));
    assert.ok(errorsOf(prodEnv({ TELEGRAM_API_ID: undefined })).some((e) => /both TELEGRAM_API_ID and TELEGRAM_API_HASH, or neither/.test(e)));
  });

  test('ENV_FILE moves the env file; a path that does not exist is called out', () => {
    const file = path.join(tmpDir(), 'my.env');
    fs.writeFileSync(file, 'TGFWD_PROBE_2=1\n', { mode: 0o600 });
    const found = resolve({}, { skipEnvFile: false, env: { ENV_FILE: file } });
    assert.equal(found.config.envFile, file);
    const missing = resolve({}, { skipEnvFile: false, env: { ENV_FILE: path.join(tmpDir(), 'nope.env') } });
    assert.ok(missing.warnings.some((w) => /ENV_FILE points to .* does not exist/.test(w)));
    assert.equal(missing.config.envFile, null);
  });

  test('weak or short secrets are rejected in production', () => {
    assert.ok(errorsOf(prodEnv({ SESSION_SECRET: 'x'.repeat(20) })).some((e) => /SESSION_SECRET is too short/.test(e)));
    assert.ok(errorsOf(prodEnv({ DASHBOARD_PASSWORD: 'changeme' })).some((e) => /too short|weak/.test(e)));
  });

  test('a leftover ADMIN_TOKEN (or _FILE) is ignored, and said out loud', () => {
    const { errors, warnings, config } = resolve(prodEnv({ ADMIN_TOKEN: 'T'.repeat(30) }));
    assert.deepEqual(errors, [], 'an old token is never a reason not to start');
    assert.equal(config.adminToken, undefined);
    assert.ok(warnings.some((w) => /ADMIN_TOKEN .* no longer read/.test(w)));
    assert.ok(resolve(prodEnv({ ADMIN_TOKEN: undefined, ADMIN_TOKEN_FILE: '/nonexistent' })).warnings.some((w) => /ADMIN_TOKEN .* no longer read/.test(w)));
  });

  test('the dashboard sign-in pair is required, and strong, in production', () => {
    assert.ok(errorsOf(prodEnv({ DASHBOARD_USER: undefined })).some((e) => /DASHBOARD_USER is required/.test(e)));
    assert.ok(errorsOf(prodEnv({ DASHBOARD_PASSWORD: undefined })).some((e) => /DASHBOARD_PASSWORD is required/.test(e)));
    assert.ok(errorsOf(prodEnv({ DASHBOARD_PASSWORD: 'password' })).some((e) => /DASHBOARD_PASSWORD is a well-known weak value/.test(e)));
    assert.ok(errorsOf(prodEnv({ DASHBOARD_PASSWORD: 'short!' })).some((e) => /DASHBOARD_PASSWORD is too short/.test(e)));
    assert.deepEqual(errorsOf(prodEnv()), [], 'the strong pair passes with everything else');
  });

  test('a key left over from development is pointed out instead of silently replaced', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, '.secret'), 'old-dev-key\n');
    const { errors } = resolveConfig({ skipEnvFile: true, dataDir: dir, env: prodEnv({ SESSION_SECRET: '' }) });
    const msg = errors.find((e) => /SESSION_SECRET is required/.test(e));
    assert.match(msg, /development run exists/);
    assert.match(msg, /keep existing accounts readable/);
  });

  test('development stays easy: secrets are generated into the data dir', () => {
    const dir = tmpDir();
    const { config, errors } = resolveConfig({ skipEnvFile: true, dataDir: dir, env: {} });
    assert.deepEqual(errors, []);
    assert.ok(config.sessionSecret.length >= 32);
    assert.equal(fs.statSync(path.join(dir, '.secret')).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(path.join(dir, '.admin-token')), false, 'the API token waits for the first sign-in, not the startup');
  });

  test('every bad value is reported by name, all at once', () => {
    const { errors } = resolve({
      PORT: '30OO', TRUST_PROXY: 'bogus', LOG_LEVEL: 'loud', LOG_FORMAT: 'xml', COOKIE_SECURE: 'maybe', PUBLIC_URL: 'not a url',
      ALLOWED_ORIGINS: 'https://ok.example,ftp://nope', BACKUP_KEEP: '-1', SHUTDOWN_TIMEOUT_MS: '5', TELEGRAM_API_ID: 'abc',
    });
    for (const name of ['PORT', 'TRUST_PROXY', 'LOG_LEVEL', 'LOG_FORMAT', 'COOKIE_SECURE', 'PUBLIC_URL', 'ALLOWED_ORIGINS', 'BACKUP_KEEP', 'SHUTDOWN_TIMEOUT_MS', 'TELEGRAM_API_ID']) {
      assert.ok(errors.some((e) => e.includes(name)), `${name} should be reported`);
    }
    assert.ok(!errors.some((e) => e.includes('https://ok.example')), 'valid entries are not blamed');
  });

  test('PORT must be a number in range (0 = pick a free port)', () => {
    assert.equal(resolve({ PORT: '0' }).config.port, 0);
    assert.equal(resolve({ PORT: '8080' }).config.port, 8080);
    assert.ok(errorsOf({ PORT: '70000' }).length > 0);
    assert.ok(errorsOf({ PORT: '12.5' }).length > 0);
    assert.equal(resolve({ PORT: '' }).config.port, 3000, 'blank (as in .env.example) means default');
  });

  test('TRUST_PROXY understands keywords, hop counts, true/false and CIDR lists', () => {
    const tp = (v) => resolve({ TRUST_PROXY: v }).config.trustProxy;
    assert.equal(tp(''), false);
    assert.equal(tp('false'), false);
    assert.equal(tp('true'), true);
    assert.equal(tp('1'), 1);
    assert.deepEqual(tp('loopback'), ['loopback']);
    assert.deepEqual(tp('10.0.0.0/8, loopback, 2001:db8::/32'), ['10.0.0.0/8', 'loopback', '2001:db8::/32']);
    assert.ok(errorsOf({ TRUST_PROXY: '10.0.0.0/99' }).length > 0);
    assert.ok(errorsOf({ TRUST_PROXY: 'nginx' }).length > 0);
  });

  test('PUBLIC_URL and ALLOWED_ORIGINS become a de-duplicated list of origins', () => {
    const { config } = resolve({ PUBLIC_URL: 'https://tg.example.com/ignored/path', ALLOWED_ORIGINS: 'https://tg.example.com, https://other.example:8443' });
    assert.deepEqual(config.allowedOrigins, ['https://tg.example.com', 'https://other.example:8443']);
    assert.equal(config.publicUrl, 'https://tg.example.com');
  });

  test('warnings: plain-http public URL and a public bind without a proxy in production', () => {
    assert.ok(resolve(prodEnv({ PUBLIC_URL: 'http://tg.example.com' })).warnings.some((w) => /plain http/.test(w)));
    assert.ok(resolve(prodEnv({ HOST: '0.0.0.0' })).warnings.some((w) => /TRUST_PROXY/.test(w)));
    assert.deepEqual(resolve(prodEnv({ HOST: '0.0.0.0', TRUST_PROXY: '1' })).warnings, []);
    assert.ok(resolve({ TELEGRAM_API_HASH: 'nothex' }).warnings.some((w) => /32-character hex/.test(w)));
  });

  test('*_FILE variables read secrets from files (Docker / Kubernetes secrets)', () => {
    const dir = tmpDir();
    const secretFile = path.join(dir, 'secret');
    fs.writeFileSync(secretFile, `${STRONG_SECRET}\n`);
    const { config, errors } = resolve(prodEnv({ SESSION_SECRET: undefined, SESSION_SECRET_FILE: secretFile }));
    assert.deepEqual(errors, []);
    assert.equal(config.sessionSecret, STRONG_SECRET, 'trailing newline trimmed');

    assert.ok(errorsOf(prodEnv({ SESSION_SECRET_FILE: secretFile })).some((e) => /either SESSION_SECRET or SESSION_SECRET_FILE/.test(e)));
    assert.ok(errorsOf(prodEnv({ SESSION_SECRET: undefined, SESSION_SECRET_FILE: path.join(dir, 'missing') })).some((e) => /SESSION_SECRET_FILE .* can't be read/.test(e)));
  });

  test('dry run (npm run check) creates nothing on disk', () => {
    const dir = path.join(tmpDir(), 'not-yet');
    resolveConfig({ skipEnvFile: true, dataDir: dir, dryRun: true, env: {} });
    assert.equal(fs.existsSync(dir), false);
  });

  test('loadConfig throws one ConfigError that lists every problem', () => {
    assert.throws(
      () => loadConfig({ skipEnvFile: true, dataDir: tmpDir(), env: { NODE_ENV: 'production', PORT: 'x' } }),
      (e) => e instanceof ConfigError && e.errors.length >= 3 && /SESSION_SECRET/.test(e.message) && /PORT/.test(e.message),
    );
  });

  test('a world-readable .env is flagged', () => {
    const file = path.join(tmpDir(), '.env');
    fs.writeFileSync(file, 'TGFWD_PROBE=1\n', { mode: 0o644 });
    assert.ok(resolve({}, { skipEnvFile: false, envFile: file }).warnings.some((w) => /readable by other users/.test(w)));
    fs.chmodSync(file, 0o600);
    assert.ok(!resolve({}, { skipEnvFile: false, envFile: file }).warnings.some((w) => /readable by other users/.test(w)));
  });
});

// ---- logger -----------------------------------------------------------------------------------------

describe('logger', () => {
  const capture = (opts = {}) => {
    const lines = [];
    const log = createLogger({ sink: (l, lvl) => lines.push({ l, lvl }), now: () => new Date('2026-11-29T10:00:00.000Z'), ...opts });
    return { log, lines, json: () => lines.map((x) => JSON.parse(x.l)) };
  };

  test('JSON mode writes one parseable object per line with timestamp, level, msg and fields', () => {
    const { log, json } = capture({ format: 'json' });
    log.info('listening', { port: 3000 });
    assert.deepEqual(json()[0], { ts: '2026-11-29T10:00:00.000Z', level: 'info', msg: 'listening', port: 3000 });
  });

  test('levels are filtered', () => {
    const { log, lines } = capture({ format: 'json', level: 'warn' });
    log.debug('d');
    log.info('i');
    log.warn('w');
    log.error('e');
    assert.equal(lines.length, 2);
    const silent = capture({ format: 'json', level: 'silent' });
    silent.log.error('x');
    assert.equal(silent.lines.length, 0);
  });

  test('sensitive field names are redacted at any depth', () => {
    const { log, json } = capture({ format: 'json' });
    log.info('req', { token: 'abc', body: { password: 'p', nested: { sessionString: 's', ok: 1 } }, headers: [{ cookie: 'c' }], apiHash: 'h', code: '12345', user: 'alice' });
    const out = json()[0];
    assert.deepEqual(out.body, { password: '[redacted]', nested: { sessionString: '[redacted]', ok: 1 } });
    assert.equal(out.token, '[redacted]');
    assert.equal(out.headers[0].cookie, '[redacted]');
    assert.equal(out.apiHash, '[redacted]');
    assert.equal(out.code, '[redacted]');
    assert.equal(out.user, 'alice');
  });

  test('console-style calls: strings join, Errors become structured, BigInt survives', () => {
    const { log, json } = capture({ format: 'json' });
    log.warn('[acc] could not connect:', Object.assign(new Error('boom'), { code: 'ECONNRESET' }), { chat: 10n });
    const out = json()[0];
    assert.equal(out.msg, '[acc] could not connect: boom');
    assert.equal(out.err.code, 'ECONNRESET');
    assert.equal(out.err.message, 'boom');
    assert.equal(out.chat, '10');
  });

  test('child loggers add bindings; log() is an alias of info()', () => {
    const { log, json } = capture({ format: 'json' });
    log.child({ account: 'a1' }).log('hello');
    assert.deepEqual([json()[0].account, json()[0].level], ['a1', 'info']);
  });

  test('pretty mode is a readable single line', () => {
    const { log, lines } = capture({ format: 'pretty' });
    log.info('listening', { port: 3000, host: '127.0.0.1' });
    assert.equal(lines[0].l, '10:00:00 INFO  listening  port=3000 host="127.0.0.1"');
  });

  test('warnings and errors go to stderr by default sink, info to stdout', () => {
    const seen = [];
    const orig = [process.stdout.write, process.stderr.write];
    process.stdout.write = (s) => (seen.push(['out', String(s)]), true);
    process.stderr.write = (s) => (seen.push(['err', String(s)]), true);
    try {
      const log = createLogger({ format: 'json' });
      log.info('a');
      log.error('b');
    } finally {
      [process.stdout.write, process.stderr.write] = orig;
    }
    assert.deepEqual(seen.map((x) => x[0]), ['out', 'err']);
  });
});

// ---- single-instance lock ------------------------------------------------------------------------------

describe('instance lock', () => {
  const lockPath = () => path.join(tmpDir(), '.lock');
  const writeLock = (file, info, ageMs = 0) => {
    fs.writeFileSync(file, JSON.stringify(info));
    const t = new Date(Date.now() - ageMs);
    fs.utimesSync(file, t, t);
  };
  const HOST = os.hostname();

  test('acquire creates a private lock file, release removes it', () => {
    const file = lockPath();
    const lock = acquireLock(file);
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).pid, process.pid);
    lock.release();
    assert.equal(fs.existsSync(file), false);
  });

  test('a second live instance on the same host is refused, with a message that says why', () => {
    const file = lockPath();
    writeLock(file, { pid: 424242, host: HOST, token: 'x' });
    assert.throws(() => acquireLock(file, { pidAlive: () => true }), (e) => e instanceof LockError && /424242/.test(e.message) && /revoke/.test(e.message) && /--force-unlock/.test(e.message));
  });

  test('a lock held on another host (can\'t check its pid) is respected while fresh, and expires when stale', () => {
    const file = lockPath();
    writeLock(file, { pid: 7, host: 'some-other-host', token: 'x' });
    assert.throws(() => acquireLock(file, { pidAlive: () => false }), LockError);
    writeLock(file, { pid: 7, host: 'some-other-host', token: 'x' }, 60_000);
    assert.doesNotThrow(() => acquireLock(file).release());
  });

  test('stale locks are taken over: old heartbeat, dead pid on this host, our own pid (container restart)', () => {
    let file = lockPath();
    writeLock(file, { pid: 424242, host: HOST, token: 'x' }, 120_000);
    acquireLock(file, { pidAlive: () => true }).release();

    file = lockPath();
    writeLock(file, { pid: 424242, host: HOST, token: 'x' });
    acquireLock(file, { pidAlive: () => false }).release();

    file = lockPath();
    writeLock(file, { pid: process.pid, host: 'previous-container-hostname', token: 'x' });
    acquireLock(file, { pidAlive: () => true }).release();
  });

  test('an unreadable lock that is fresh is refused; --force-unlock overrides', () => {
    const file = lockPath();
    fs.writeFileSync(file, 'garbage');
    assert.throws(() => acquireLock(file), LockError);
    assert.doesNotThrow(() => acquireLock(file, { force: true }).release());
  });

  test('heartbeat keeps the lock fresh', async () => {
    const file = lockPath();
    const lock = acquireLock(file, { heartbeatMs: 20 });
    const old = new Date(Date.now() - 20_000);
    fs.utimesSync(file, old, old);
    await new Promise((r) => setTimeout(r, 100));
    assert.ok(Date.now() - fs.statSync(file).mtimeMs < 2000, 'mtime was refreshed');
    lock.release();
  });

  test('if another process takes the lock over, the running instance finds out and can stop', async () => {
    const file = lockPath();
    let lostTo = null;
    const lock = acquireLock(file, { heartbeatMs: 20, onLost: (holder) => (lostTo = holder) });
    writeLock(file, { pid: 99, host: 'thief', token: 'someone-else' });
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(lostTo?.pid, 99);
    lock.release();
    assert.equal(fs.existsSync(file), true, 'release must not delete a lock that now belongs to someone else');
  });
});

// ---- backups ------------------------------------------------------------------------------------------------

describe('backups', () => {
  const setup = () => {
    const dir = tmpDir();
    const file = path.join(dir, 'store.json');
    fs.writeFileSync(file, '{"accounts":[]}');
    return { file, dir: path.join(dir, 'backups') };
  };
  const at = (sec) => () => new Date(Date.UTC(2026, 10, 29, 10, 0, sec));

  test('writes a timestamped private copy', () => {
    const { file, dir } = setup();
    const out = createBackup({ file, dir, keep: 3, now: at(5) });
    assert.equal(path.basename(out), 'store-20261129-100005.json');
    assert.equal(fs.readFileSync(out, 'utf8'), '{"accounts":[]}');
    assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  });

  test('keeps only the newest N and lists newest first', () => {
    const { file, dir } = setup();
    for (const s of [1, 2, 3, 4, 5]) createBackup({ file, dir, keep: 3, now: at(s) });
    assert.deepEqual(listBackups(dir).map((f) => path.basename(f)), ['store-20261129-100005.json', 'store-20261129-100004.json', 'store-20261129-100003.json']);
  });

  test('disabled (keep=0) or nothing to back up: does nothing', () => {
    const { file, dir } = setup();
    assert.equal(createBackup({ file, dir, keep: 0 }), null);
    assert.equal(fs.existsSync(dir), false);
    assert.equal(createBackup({ file: path.join(dir, 'missing.json'), dir, keep: 3 }), null);
  });

  test('files that are not ours are never deleted', () => {
    const { file, dir } = setup();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'notes.txt'), 'mine');
    for (const s of [1, 2, 3]) createBackup({ file, dir, keep: 1, now: at(s) });
    assert.ok(fs.existsSync(path.join(dir, 'notes.txt')));
  });
});

// ---- store hardening ----------------------------------------------------------------------------------------

describe('store hardening', () => {
  test('a corrupt store.json stops the app with a clear message and is left untouched', () => {
    const dir = tmpDir();
    const file = path.join(dir, 'store.json');
    fs.writeFileSync(file, '{"accounts": [ {"id": "a1", ');
    const before = fs.readFileSync(file, 'utf8');
    assert.throws(() => new Store({ file, cipher: makeCipher(STRONG_SECRET) }), (e) => e instanceof StoreError && e.message.includes(file) && /backups/.test(e.message) && /overwrite/.test(e.message));
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  });

  test('a store with the wrong shape is rejected the same way', () => {
    for (const body of ['[]', '"hi"', '{"accounts":"nope"}', '{"rules":{}}']) {
      const file = path.join(tmpDir(), 'store.json');
      fs.writeFileSync(file, body);
      assert.throws(() => new Store({ file, cipher: makeCipher(STRONG_SECRET) }), StoreError, body);
    }
  });

  test('a wrong SESSION_SECRET is detected up front, a right one is not', () => {
    const file = path.join(tmpDir(), 'store.json');
    const a = new Store({ file, cipher: makeCipher(STRONG_SECRET) });
    const acc = a.upsertAccount({ userId: 1, phone: '+1', username: 'u', name: 'U', session: 'SESSION' });
    assert.deepEqual(new Store({ file, cipher: makeCipher(STRONG_SECRET) }).undecryptableAccounts(), []);
    assert.deepEqual(new Store({ file, cipher: makeCipher('a-completely-different-secret-value') }).undecryptableAccounts(), [acc.id]);
  });

  test('Telegram app credentials: validated, stored encrypted, kept across other saves and restarts', () => {
    const file = path.join(tmpDir(), 'store.json');
    const HASH = 'ab12'.repeat(8);
    let s = new Store({ file, cipher: makeCipher(STRONG_SECRET) });
    assert.equal(s.getApiCredentials(), null);

    assert.throws(() => s.setApiCredentials({ apiId: 'x', apiHash: HASH }), /app ID/);
    assert.throws(() => s.setApiCredentials({ apiId: 0, apiHash: HASH }), /app ID/);
    assert.throws(() => s.setApiCredentials({ apiId: 1, apiHash: 'short' }), /32 hexadecimal/);
    assert.equal(s.getApiCredentials(), null, 'nothing saved by a rejected call');

    s.setApiCredentials({ apiId: '24680', apiHash: HASH });
    s.upsertAccount({ userId: 1, phone: '+1', username: 'u', name: 'U', session: 'S' }); // another save must not drop them
    assert.ok(!fs.readFileSync(file, 'utf8').includes(HASH), 'hash is encrypted at rest');

    s = new Store({ file, cipher: makeCipher(STRONG_SECRET) });
    assert.equal(s.getApiCredentials().apiId, 24680);
    assert.equal(s.getApiCredentials().apiHash, HASH);
    assert.equal(s.apiCredentialsUnreadable(), false);
  });

  test('saved credentials with the wrong SESSION_SECRET are flagged, not silently dropped', () => {
    const file = path.join(tmpDir(), 'store.json');
    new Store({ file, cipher: makeCipher(STRONG_SECRET) }).setApiCredentials({ apiId: 1, apiHash: 'cd34'.repeat(8) });
    const wrong = new Store({ file, cipher: makeCipher('a-completely-different-secret-value') });
    assert.equal(wrong.apiCredentialsUnreadable(), true);
    assert.equal(wrong.getApiCredentials(), null);
    assert.deepEqual(wrong.undecryptableAccounts(), [], 'and it is not mistaken for an account problem');
  });

  test('saving leaves no temp files behind and the result is valid JSON', () => {
    const dir = tmpDir();
    const file = path.join(dir, 'store.json');
    const s = new Store({ file, cipher: makeCipher(STRONG_SECRET) });
    s.upsertAccount({ userId: 1, phone: '+1', username: 'u', name: 'U', session: 'S' });
    s.setAntiban({ preset: 'fast' });
    assert.deepEqual(fs.readdirSync(dir), ['store.json']);
    assert.doesNotThrow(() => JSON.parse(fs.readFileSync(file, 'utf8')));
  });
});

// ---- server behaviour in production ----------------------------------------------------------------------------

describe('server: proxy, headers, health, origin, cookies', () => {
  const TOKEN = 'test-admin-token-123';
  const withServer = async (env, fn, opts) => {
    const stack = makeStack({ env });
    const srv = await startServer(stack, opts);
    try {
      return await fn(srv, stack);
    } finally {
      await srv.close();
    }
  };
  const post = (srv, p, body, headers = {}) =>
    fetch(srv.base + p, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
  const login = (srv, headers = {}) => post(srv, '/api/session', { ...DASH_LOGIN }, headers);

  test('/healthz and /readyz need no login and reveal nothing about accounts; readyz goes 503 while shutting down', () =>
    withServer({}, async (srv) => {
      const h = await fetch(srv.base + '/healthz');
      assert.equal(h.status, 200);
      const hb = await h.json();
      assert.deepEqual(Object.keys(hb).sort(), ['status', 'uptime']);
      assert.equal(h.headers.get('cache-control'), 'no-store');
      assert.deepEqual(await (await fetch(srv.base + '/readyz')).json(), { ready: true });

      srv.app.locals.shuttingDown = true;
      const r = await fetch(srv.base + '/readyz');
      assert.equal(r.status, 503);
      assert.deepEqual(await r.json(), { ready: false });
      assert.equal((await fetch(srv.base + '/healthz')).status, 200, 'liveness stays up while draining');
    }));

  test('API responses are never cached; static files can be revalidated with an ETag', () =>
    withServer({}, async (srv) => {
      assert.equal((await fetch(srv.base + '/api/session')).headers.get('cache-control'), 'no-store');
      // plain http: fetch() would turn If-None-Match into "Cache-Control: no-cache" (browser fetch semantics)
      const get = (headers = {}) => new Promise((res) => http.get(`${srv.base}/app.js`, { headers }, (r) => { r.resume(); r.on('end', () => res(r)); }));
      const page = await get();
      assert.equal(page.statusCode, 200);
      assert.ok(!/no-store/.test(page.headers['cache-control'] ?? ''));
      assert.ok(page.headers.etag);
      assert.equal((await get({ 'If-None-Match': page.headers.etag })).statusCode, 304);
    }));

  test('extra browser hardening headers are present', () =>
    withServer({}, async (srv) => {
      const res = await fetch(srv.base + '/');
      assert.equal(res.headers.get('cross-origin-opener-policy'), 'same-origin');
      assert.equal(res.headers.get('cross-origin-resource-policy'), 'same-origin');
      assert.match(res.headers.get('permissions-policy'), /camera=\(\)/);
    }));

  test('HSTS and Secure cookies follow the REAL scheme: only trusted proxies can say "https"', async () => {
    await withServer({ TRUST_PROXY: 'loopback' }, async (srv) => {
      const secure = await login(srv, { 'X-Forwarded-Proto': 'https' });
      assert.match(secure.headers.get('strict-transport-security'), /max-age=31536000/);
      assert.match(secure.headers.get('set-cookie'), /; Secure/);
      const plain = await login(srv);
      assert.equal(plain.headers.get('strict-transport-security'), null, 'no HSTS on plain http');
      assert.doesNotMatch(plain.headers.get('set-cookie'), /Secure/);
    });
    await withServer({}, async (srv) => {
      const spoofed = await login(srv, { 'X-Forwarded-Proto': 'https' });
      assert.equal(spoofed.headers.get('strict-transport-security'), null, 'without TRUST_PROXY the header is ignored');
      assert.doesNotMatch(spoofed.headers.get('set-cookie'), /Secure/);
    });
  });

  test('COOKIE_SECURE / PUBLIC_URL override the automatic choice', async () => {
    const cookie = (env, headers) => withServer(env, async (srv) => (await login(srv, headers)).headers.get('set-cookie'));
    assert.match(await cookie({ COOKIE_SECURE: 'true' }), /; Secure/);
    assert.doesNotMatch(await cookie({ COOKIE_SECURE: 'false', TRUST_PROXY: 'loopback' }, { 'X-Forwarded-Proto': 'https' }), /Secure/);
    assert.match(await cookie({ PUBLIC_URL: 'https://tg.example.com' }), /; Secure/, 'proxy that forgets X-Forwarded-Proto: PUBLIC_URL is https');
    assert.doesNotMatch(await cookie({ PUBLIC_URL: 'http://localhost:3000' }), /Secure/);
  });

  test('the cookie keeps its security attributes', () =>
    withServer({}, async (srv) => {
      const c = (await login(srv)).headers.get('set-cookie');
      assert.match(c, /HttpOnly/);
      assert.match(c, /SameSite=Strict/);
      assert.match(c, /Path=\//);
      assert.ok(!c.includes(TOKEN));
    }));

  test('origin check: same host, PUBLIC_URL and ALLOWED_ORIGINS pass; strangers do not', async () => {
    await withServer({ PUBLIC_URL: 'https://tg.example.com', ALLOWED_ORIGINS: 'https://alt.example.com:8443' }, async (srv) => {
      const status = async (origin) => (await post(srv, '/api/session', { ...DASH_LOGIN, password: 'wrong' }, { Origin: origin })).status;
      assert.equal(await status(srv.base), 401, 'same origin: reaches the auth check');
      assert.equal(await status('https://tg.example.com'), 401, 'PUBLIC_URL behind a proxy that rewrites Host');
      assert.equal(await status('https://alt.example.com:8443'), 401);
      assert.equal(await status('https://evil.example'), 403);
      assert.equal(await status('https://tg.example.com.evil.example'), 403, 'no suffix tricks');
      assert.equal(await status('null'), 403);
    });
  });

  test('X-Forwarded-Host is believed only when the proxy is trusted', async () => {
    const hdr = { Origin: 'https://dash.example.com', 'X-Forwarded-Host': 'dash.example.com' };
    await withServer({ TRUST_PROXY: 'loopback' }, async (srv) => assert.equal((await post(srv, '/api/session', { ...DASH_LOGIN, password: 'x' }, hdr)).status, 401));
    await withServer({}, async (srv) => assert.equal((await post(srv, '/api/session', { ...DASH_LOGIN, password: 'x' }, hdr)).status, 403));
  });

  test('brute-force limit is per REAL client: trusted proxies pass the client IP on, others cannot spoof it', async () => {
    await withServer({ TRUST_PROXY: 'loopback' }, async (srv) => {
      for (let i = 0; i < 10; i++) await post(srv, '/api/session', { ...DASH_LOGIN, password: `bad${i}` }, { 'X-Forwarded-For': '203.0.113.7' });
      assert.equal((await post(srv, '/api/session', { ...DASH_LOGIN, password: 'bad' }, { 'X-Forwarded-For': '203.0.113.7' })).status, 429, 'the attacker is locked out');
      assert.equal((await post(srv, '/api/session', { ...DASH_LOGIN, password: 'bad' }, { 'X-Forwarded-For': '198.51.100.9' })).status, 401, 'other users behind the same proxy are not');
    });
    await withServer({}, async (srv) => {
      for (let i = 0; i < 10; i++) await post(srv, '/api/session', { ...DASH_LOGIN, password: `bad${i}` }, { 'X-Forwarded-For': `10.0.0.${i}` });
      assert.equal((await post(srv, '/api/session', { ...DASH_LOGIN, password: 'bad' }, { 'X-Forwarded-For': '10.9.9.9' })).status, 429, 'rotating a spoofed header does not reset the limiter');
    });
  });

  test('slow-client timeouts are set', () =>
    withServer({}, async (srv) => {
      assert.equal(srv.server.requestTimeout, 30_000);
      assert.equal(srv.server.headersTimeout, 15_000);
      assert.equal(srv.server.keepAliveTimeout, 65_000);
    }));

  test('request logs: one structured line per API call, no query string, no body, no secrets, nothing for health checks', async () => {
    const lines = [];
    const log = createLogger({ level: 'debug', format: 'json', sink: (l) => lines.push(JSON.parse(l)) });
    await withServer({}, async (srv) => {
      await fetch(srv.base + '/healthz');
      await fetch(srv.base + '/readyz');
      await post(srv, '/api/session', { ...DASH_LOGIN });
      await fetch(srv.base + '/api/state?token=leak-me&x=1');
    }, { log });
    const reqs = lines.filter((l) => l.msg === 'request');
    assert.deepEqual(reqs.map((r) => `${r.method} ${r.path} ${r.status}`), ['POST /api/session 200', 'GET /api/state 401']);
    assert.ok(reqs.every((r) => typeof r.ms === 'number' && r.ip));
    const everything = JSON.stringify(lines);
    assert.ok(!everything.includes(TOKEN) && !everything.includes('leak-me'));
  });
});

// ---- operator scripts ---------------------------------------------------------------------------------------------

describe('npm run setup', () => {
  const parseEnv = (text) => Object.fromEntries(text.split('\n').filter((l) => /^[A-Z_]+=/.test(l)).map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));

  test('creates a private .env with strong generated secrets that pass the production checks', () => {
    const dir = tmpDir();
    const r = runSetup({ dir, production: true, apiId: '12345', apiHash: 'ab'.repeat(16) });
    assert.equal(r.created, true);
    assert.equal(fs.statSync(path.join(dir, '.env')).mode & 0o777, 0o600);

    const env = parseEnv(fs.readFileSync(path.join(dir, '.env'), 'utf8'));
    assert.equal(env.NODE_ENV, 'production');
    assert.equal(env.ADMIN_TOKEN, undefined, 'setup writes no API token — the first sign-in creates it');
    assert.equal(env.DASHBOARD_USER, 'admin');
    assert.equal(env.DASHBOARD_PASSWORD, r.dashboardPassword);
    assert.ok(env.SESSION_SECRET.length >= 32);
    assert.ok(env.DASHBOARD_PASSWORD.length >= 12);
    assert.equal(env.TELEGRAM_API_ID, '12345');
    assert.equal(env.HOST, '127.0.0.1', 'the rest of .env.example is preserved');

    const { errors } = resolveConfig({ skipEnvFile: true, dataDir: tmpDir(), env });
    assert.deepEqual(errors, [], 'what setup writes is accepted by production validation');
  });

  test('without --production the mode stays development; missing API credentials are flagged for the next step', () => {
    const dir = tmpDir();
    const r = runSetup({ dir });
    assert.equal(r.needsApiCredentials, true);
    assert.equal(parseEnv(fs.readFileSync(path.join(dir, '.env'), 'utf8')).NODE_ENV, '');
  });

  test('two runs generate different secrets', () => {
    assert.notEqual(runSetup({ dir: tmpDir() }).dashboardPassword, runSetup({ dir: tmpDir() }).dashboardPassword);
  });

  test('never overwrites an existing .env (that would orphan the saved accounts)', () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, '.env'), 'SESSION_SECRET=precious\n');
    const r = runSetup({ dir, production: true });
    assert.equal(r.created, false);
    assert.equal(fs.readFileSync(path.join(dir, '.env'), 'utf8'), 'SESSION_SECRET=precious\n');
  });

  test('warns about malformed Telegram credentials but still writes the file', () => {
    const r = runSetup({ dir: tmpDir(), apiId: 'abc', apiHash: 'short' });
    assert.equal(r.warnings.length, 2);
  });

  test('applyValues replaces active and commented keys and appends missing ones', () => {
    const out = applyValues('A=1\n# B=2\nC=3\n', { A: 'x', B: 'y', D: 'z' });
    assert.equal(out, 'A=x\nB=y\nC=3\nD=z\n');
  });
});

describe('npm run check', () => {
  const run = (env, dataDir = tmpDir()) => runCheck({ skipEnvFile: true, dataDir, env });
  const text = (r) => r.lines.map((l) => `${l.level}:${l.text}`).join('\n');

  test('a good production setup passes', async () => {
    const r = await run(prodEnv({ PORT: '0' }));
    assert.equal(r.ok, true, text(r));
    assert.match(text(r), /Configuration is valid/);
    assert.match(text(r), /fresh install/);
  });

  test('configuration problems fail the check and nothing is created on disk', async () => {
    const dir = path.join(tmpDir(), 'fresh');
    const r = await run({ NODE_ENV: 'production' }, dir);
    assert.equal(r.ok, false);
    assert.match(text(r), /error:SESSION_SECRET is required/);
    assert.equal(fs.existsSync(dir), false);
  });

  test('verifies that SESSION_SECRET opens the saved accounts', async () => {
    const dir = tmpDir();
    const store = new Store({ file: path.join(dir, 'store.json'), cipher: makeCipher(STRONG_SECRET) });
    store.upsertAccount({ userId: 1, phone: '+1', username: 'u', name: 'U', session: 'S' });
    const good = await run(prodEnv({ PORT: '0' }), dir);
    assert.match(text(good), /Store OK: 1 account\(s\)/);
    const bad = await run(prodEnv({ PORT: '0', SESSION_SECRET: 'z'.repeat(40) }), dir);
    assert.equal(bad.ok, false);
    assert.match(text(bad), /SESSION_SECRET does not match: 1 of 1/);
  });

  test('reports a corrupt store, a running instance, and a stale lock', async () => {
    const dir = tmpDir();
    fs.writeFileSync(path.join(dir, 'store.json'), '{broken');
    assert.match(text(await run(prodEnv({ PORT: '0' }), dir)), /error:Can't read/);

    const dir2 = tmpDir();
    const lock = acquireLock(path.join(dir2, '.lock'));
    fs.writeFileSync(path.join(dir2, '.lock'), JSON.stringify({ pid: 4242, host: 'h', token: lock.token }));
    assert.match(text(await run(prodEnv({ PORT: '0' }), dir2)), /warn:An instance appears to be running \(pid 4242/);
    lock.release();

    const dir3 = tmpDir();
    fs.writeFileSync(path.join(dir3, '.lock'), '{}');
    const old = new Date(Date.now() - 600_000);
    fs.utimesSync(path.join(dir3, '.lock'), old, old);
    assert.match(text(await run(prodEnv({ PORT: '0' }), dir3)), /stale lock/);
  });

  test('a port that is already taken is reported', async () => {
    const net = await import('node:net');
    const blocker = net.createServer();
    await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
    try {
      const r = await run(prodEnv({ PORT: String(blocker.address().port), HOST: '127.0.0.1' }));
      assert.match(text(r), /warn:Port \d+ on 127\.0\.0\.1 is already in use/);
    } finally {
      blocker.close();
    }
  });
});
