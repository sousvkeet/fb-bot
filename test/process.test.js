/**
 * End-to-end: start the REAL entrypoint (src/index.js) as a child process and check what an operator sees:
 * startup, refusal to run with bad config, the single-instance lock, graceful shutdown and exit codes.
 */
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { after, describe, test } from 'node:test';
import { makeCipher } from '../src/crypto.js';
import { Store } from '../src/store.js';
import { tmpDir, waitFor } from './helpers.js';

const ROOT = path.resolve(import.meta.dirname, '..');
const SESSION_SECRET = 'e2e-session-secret-with-32-or-more-characters!';
const API_HASH = 'c0ffee00'.repeat(4);
const children = new Set();

after(() => {
  for (const c of children) c.kill('SIGKILL');
});

// The child must not read the developer's real ROOT/.env: point ENV_FILE at an empty file.
const EMPTY_ENV_FILE = path.join(tmpDir(), 'empty.env');
fs.writeFileSync(EMPTY_ENV_FILE, '');

function prodEnv(dataDir, extra = {}) {
  return {
    NODE_ENV: 'production',
    HOST: '127.0.0.1',
    PORT: '0',
    DATA_DIR: dataDir,
    SESSION_SECRET,
    DASHBOARD_USER: 'e2e-user',
    DASHBOARD_PASSWORD: 'e2e-dashboard-password',
    TELEGRAM_API_ID: '12345',
    TELEGRAM_API_HASH: API_HASH,
    ...extra,
  };
}

/** Run src/index.js with ONLY the given environment (no leakage from the developer's shell). */
function run(env, args = []) {
  const child = spawn(process.execPath, ['src/index.js', ...args], {
    cwd: ROOT,
    env: { PATH: process.env.PATH, HOME: process.env.HOME, ENV_FILE: EMPTY_ENV_FILE, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  children.add(child);
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => (stdout += d));
  child.stderr.on('data', (d) => (stderr += d));
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
  const api = {
    child,
    exited,
    out: () => stdout,
    err: () => stderr,
    all: () => stdout + stderr,
    jsonLines: () => stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    /** JSON log lines from stdout AND stderr (warnings and errors go to stderr). */
    allJson: () => (stdout + stderr).split('\n').filter(Boolean).map((l) => JSON.parse(l)),
    async listening() {
      const line = await waitFor(() => stdout.split('\n').find((l) => l.includes('"msg":"listening"')), { timeout: 15_000, step: 25 });
      const { port } = JSON.parse(line);
      return `http://127.0.0.1:${port}`;
    },
    /** Wait for the process to exit; if it keeps running, kill it and fail with everything it printed. */
    exit(timeoutMs = 15_000) {
      return Promise.race([
        exited,
        new Promise((_, reject) =>
          setTimeout(() => {
            child.kill('SIGKILL');
            reject(new Error(`expected the process to exit, but it kept running.\n--- stdout ---\n${stdout}\n--- stderr ---\n${stderr}`));
          }, timeoutMs),
        ),
      ]);
    },
    async stop(signal = 'SIGTERM') {
      child.kill(signal);
      return Promise.race([exited, new Promise((_, rej) => setTimeout(() => rej(new Error('did not exit after ' + signal)), 10_000))]);
    },
  };
  return api;
}

describe('production process', () => {
  test('starts, serves health checks, logs only JSON without secrets, and stops cleanly on SIGTERM', async () => {
    const dir = tmpDir();
    const app = run(prodEnv(dir));
    const base = await app.listening();

    const health = await fetch(`${base}/healthz`);
    assert.equal(health.status, 200);
    assert.deepEqual(await (await fetch(`${base}/readyz`)).json(), { ready: true });
    assert.match(await (await fetch(`${base}/`)).text(), /Telegram Auto-Forward/);

    const lock = JSON.parse(fs.readFileSync(path.join(dir, '.lock'), 'utf8'));
    assert.equal(lock.pid, app.child.pid, 'holds the instance lock');

    const exit = await app.stop('SIGTERM');
    assert.equal(exit.code, 0);
    assert.equal(fs.existsSync(path.join(dir, '.lock')), false, 'lock released on shutdown');

    const lines = app.jsonLines(); // throws if any line is not JSON
    assert.deepEqual(lines.filter((l) => ['listening', 'shutting down', 'stopped'].includes(l.msg)).map((l) => l.msg), ['listening', 'shutting down', 'stopped']);
    assert.equal(lines.find((l) => l.msg === 'listening').env, 'production');
    const everything = app.all();
    for (const secret of [SESSION_SECRET, API_HASH, 'e2e-dashboard-password']) assert.ok(!everything.includes(secret), 'a secret leaked into the logs');
    assert.ok(!/Dashboard token|Dashboard sign-in|API token/i.test(everything), 'production never prints the generated credentials');
    assert.deepEqual(fs.readdirSync(dir).filter((f) => f.startsWith('.')), [], 'no secret files generated in production');
  });

  test('a second instance on the same data directory is refused (exit 75) and the first is unaffected', async () => {
    const dir = tmpDir();
    const first = run(prodEnv(dir));
    const base = await first.listening();

    const second = run(prodEnv(dir));
    const exit = await second.exit();
    assert.equal(exit.code, 75);
    assert.match(second.all(), /Another instance/);
    assert.match(second.all(), /revoke/);

    assert.equal((await fetch(`${base}/healthz`)).status, 200, 'the running instance is still fine');
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, '.lock'), 'utf8')).pid, first.child.pid, 'and still owns the lock');
    assert.equal((await first.stop()).code, 0);
  });

  test('--force-unlock takes over a lock that looks alive', async () => {
    const dir = tmpDir();
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, '.lock'), JSON.stringify({ pid: 1, host: 'some-other-host', token: 'x' }));
    const refused = run(prodEnv(dir));
    assert.equal((await refused.exit()).code, 75);

    const forced = run(prodEnv(dir), ['--force-unlock']);
    await forced.listening();
    assert.equal((await forced.stop()).code, 0);
  });

  test('bad configuration: exit 78 (do not restart), every problem listed, nothing created', async () => {
    const dir = path.join(tmpDir(), 'data');
    const app = run({ NODE_ENV: 'production', DATA_DIR: dir, PORT: 'abc' });
    const exit = await app.exit();
    assert.equal(exit.code, 78);
    const msg = JSON.parse(app.all().trim().split('\n').pop());
    assert.match(msg.msg, /Invalid configuration/);
    const joined = msg.errors.join('\n');
    for (const name of ['SESSION_SECRET', 'DASHBOARD_USER', 'PORT']) assert.match(joined, new RegExp(name));
    assert.doesNotMatch(joined, /TELEGRAM_API_ID/, 'Telegram app credentials are optional now: the dashboard sets them up');
    assert.deepEqual(fs.readdirSync(dir), [], 'no secrets or lock written');
  });

  test('a corrupt store.json stops startup with a clear message, leaves the file alone, and releases the lock', async () => {
    const dir = tmpDir();
    const storeFile = path.join(dir, 'store.json');
    fs.writeFileSync(storeFile, '{"accounts": [ {"id":');
    const app = run(prodEnv(dir));
    assert.equal((await app.exit()).code, 78);
    assert.match(app.all(), /Can't read/);
    assert.match(app.all(), /backups/);
    assert.equal(fs.readFileSync(storeFile, 'utf8'), '{"accounts": [ {"id":', 'untouched');
    assert.equal(fs.existsSync(path.join(dir, '.lock')), false, 'a failed start must not leave the lock behind');
  });

  test('a wrong SESSION_SECRET stops startup instead of pretending every account was logged out', async () => {
    const dir = tmpDir();
    new Store({ file: path.join(dir, 'store.json'), cipher: makeCipher(SESSION_SECRET) }).upsertAccount({ userId: 1, phone: '+1', username: 'u', name: 'U', session: 'S' });
    const app = run(prodEnv(dir, { SESSION_SECRET: 'a-different-secret-that-is-long-enough-123' }));
    assert.equal((await app.exit()).code, 78);
    assert.match(app.all(), /SESSION_SECRET does not match/);
    assert.match(app.all(), /1 of the 1 saved account/);
    assert.equal(fs.existsSync(path.join(dir, '.lock')), false);
  });

  test('a busy port is a retryable failure (exit 75) and releases the lock', async () => {
    const blocker = net.createServer();
    await new Promise((r) => blocker.listen(0, '127.0.0.1', r));
    try {
      const dir = tmpDir();
      const app = run(prodEnv(dir, { PORT: String(blocker.address().port) }));
      assert.equal((await app.exit()).code, 75);
      assert.match(app.all(), /already in use/);
      assert.equal(fs.existsSync(path.join(dir, '.lock')), false);
    } finally {
      blocker.close();
    }
  });

  test('a backup of the store is written at startup', async () => {
    const dir = tmpDir();
    new Store({ file: path.join(dir, 'store.json'), cipher: makeCipher(SESSION_SECRET) }).setAntiban({ preset: 'balanced' });
    const app = run(prodEnv(dir));
    await app.listening();
    const backups = fs.readdirSync(path.join(dir, 'backups'));
    assert.equal(backups.length, 1);
    assert.match(backups[0], /^store-\d{8}-\d{6}\.json$/);
    assert.ok(app.jsonLines().some((l) => l.msg === 'backup written'));
    await app.stop();
  });

  test('BACKUP_KEEP=0 turns backups off', async () => {
    const dir = tmpDir();
    new Store({ file: path.join(dir, 'store.json'), cipher: makeCipher(SESSION_SECRET) }).setAntiban({ preset: 'fast' });
    const app = run(prodEnv(dir, { BACKUP_KEEP: '0' }));
    await app.listening();
    assert.equal(fs.existsSync(path.join(dir, 'backups')), false);
    await app.stop();
  });
});

/** Sign in to a running dashboard and return /api/state. */
async function dashboardState(base) {
  const login = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ userId: 'e2e-user', password: 'e2e-dashboard-password' }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  return (await fetch(`${base}/api/state`, { headers: { Cookie: cookie } })).json();
}

describe('Telegram app credentials (set up from the dashboard)', () => {
  const NO_CREDS = { TELEGRAM_API_ID: undefined, TELEGRAM_API_HASH: undefined };

  test('production starts without them, says what to do, and the dashboard reports "not configured"', async () => {
    const app = run(prodEnv(tmpDir(), NO_CREDS));
    const base = await app.listening();
    const state = await dashboardState(base);
    assert.deepEqual(state.setup, { apiConfigured: false, apiSource: null });
    const warn = app.allJson().find((l) => l.level === 'warn' && /No Telegram app credentials yet/.test(l.msg));
    assert.ok(warn, 'a clear warning in the log');
    assert.match(warn.msg, /dashboard/);
    assert.equal((await app.stop()).code, 0);
  });

  test('credentials saved from the dashboard are picked up on the next start (and are not in .env or the logs)', async () => {
    const dir = tmpDir();
    new Store({ file: path.join(dir, 'store.json'), cipher: makeCipher(SESSION_SECRET) }).setApiCredentials({ apiId: 777001, apiHash: API_HASH });
    const app = run(prodEnv(dir, NO_CREDS));
    const base = await app.listening();
    assert.deepEqual((await dashboardState(base)).setup, { apiConfigured: true, apiSource: 'saved' });
    const loaded = app.jsonLines().find((l) => /loaded from the data store/.test(l.msg));
    assert.equal(loaded.apiId, 777001);
    assert.ok(!app.all().includes(API_HASH), 'the hash is never logged');
    assert.ok(!app.allJson().some((l) => l.level === 'warn' && /No Telegram app credentials/.test(l.msg)));
    await app.stop();
  });

  test('the environment wins when both exist', async () => {
    const dir = tmpDir();
    new Store({ file: path.join(dir, 'store.json'), cipher: makeCipher(SESSION_SECRET) }).setApiCredentials({ apiId: 777001, apiHash: 'bb'.repeat(16) });
    const app = run(prodEnv(dir));
    const base = await app.listening();
    assert.deepEqual((await dashboardState(base)).setup, { apiConfigured: true, apiSource: 'env' });
    await app.stop();
  });

  test('saved credentials with the wrong SESSION_SECRET stop startup with a clear reason', async () => {
    const dir = tmpDir();
    new Store({ file: path.join(dir, 'store.json'), cipher: makeCipher(SESSION_SECRET) }).setApiCredentials({ apiId: 777001, apiHash: API_HASH });
    const app = run(prodEnv(dir, { ...NO_CREDS, SESSION_SECRET: 'a-different-secret-that-is-long-enough-123' }));
    assert.equal((await app.exit()).code, 78);
    assert.match(app.all(), /saved Telegram app credentials/);
    assert.equal(fs.existsSync(path.join(dir, '.lock')), false);
  });
});

describe('development process (unchanged ergonomics)', () => {
  test('generates the sign-in and prints it; the API token comes into being at the first sign-in', async () => {
    const dir = tmpDir();
    const app = run({ HOST: '127.0.0.1', PORT: '0', DATA_DIR: dir });
    // the banner's last line: it is written in several chunks. The port comes from the banner too — a dev run
    // logs pretty, not JSON, so app.listening() (which waits for the JSON "listening" line) never fires here.
    const banner = await waitFor(() => /Telegram Auto-Forward is running → http:\/\/127\.0\.0\.1:(\d+)/.exec(app.out()), { timeout: 15_000, step: 25 });
    const base = `http://127.0.0.1:${banner[1]}`;
    assert.ok(!/API token/.test(app.out()), 'no token is printed at startup — none exists yet');
    assert.equal(fs.existsSync(path.join(dir, '.admin-token')), false, 'and none is generated until a sign-in asks for it');
    const signin = /Dashboard sign-in: (\S+) \/ (\S+)/.exec(app.out());
    assert.ok(signin, 'the generated dashboard sign-in is printed');
    assert.equal(signin[1], 'admin');
    assert.equal(signin[2], fs.readFileSync(path.join(dir, '.dashboard-password'), 'utf8').trim());
    assert.match(app.out(), /Telegram Auto-Forward is running/);
    assert.match(app.out(), /TELEGRAM_API_ID/, 'tells the developer about the one-time Telegram setup');

    // signing in through the gate is what creates the API token — and it works as a Bearer header at once
    const res = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ userId: signin[1], password: signin[2] }) });
    assert.equal(res.status, 200);
    const token = fs.readFileSync(path.join(dir, '.admin-token'), 'utf8').trim();
    assert.ok(token.length >= 32, 'the sign-in created a fresh token in the data dir');
    assert.equal((await fetch(`${base}/api/state`, { headers: { authorization: `Bearer ${token}` } })).status, 200, 'and the API takes it as a Bearer header');
    assert.equal((await app.stop('SIGINT')).code, 0);
  });
});

describe('startup ordering', () => {
  test('stop signals are handled as soon as the lock is held, before anything slow starts (a SIGTERM during startup must clean up)', () => {
    const code = fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'index.js'), 'utf8');
    const at = (needle) => {
      const i = code.indexOf(needle);
      assert.ok(i >= 0, `not found in src/index.js: ${needle}`);
      return i;
    };
    const lockTaken = at('acquireLock(config.lockFile');
    for (const sig of ['SIGINT', 'SIGTERM']) {
      const handler = at(`process.on('${sig}'`);
      assert.ok(handler > lockTaken, `${sig} handler needs the lock to exist when it runs`);
      assert.ok(handler < at('new Store('), `${sig} handler must be installed before the store is opened`);
      assert.ok(handler < at('await listen(app'), `${sig} handler must be installed before the server starts`);
      assert.equal(code.split(`process.on('${sig}'`).length - 1, 1, `${sig} must be registered exactly once`);
    }
  });
});
