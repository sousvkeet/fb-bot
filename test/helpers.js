import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Activity } from '../src/activity.js';
import { normalizeSettings } from '../src/antiban.js';
import { AccountManager } from '../src/accounts.js';
import { ApiSetup } from '../src/apisetup.js';
import { loadConfig } from '../src/config.js';
import { makeCipher } from '../src/crypto.js';
import { createApp, listen } from '../src/server.js';
import { Store } from '../src/store.js';

export const quiet = { log() {}, warn() {}, error() {}, info() {} };

export function tmpDir() {
  return fs.mkdtempSync(path.join(process.env.TEST_TMP ?? os.tmpdir(), 'tgfwd-'));
}

export async function waitFor(fn, { timeout = 3000, step = 10 } = {}) {
  const start = Date.now();
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() - start > timeout) throw new Error('waitFor timed out');
    await new Promise((r) => setTimeout(r, step));
  }
}

/** Virtual time: sleeping jumps the clock forward instantly, so hour-long cooldowns test in milliseconds. */
export class FakeClock {
  constructor(start = 1_700_000_000_000) { // 2023-11-14T22:13:20Z
    this.t = start;
    this.sleeps = [];
  }
  now() { return this.t; }
  async sleep(ms) {
    this.sleeps.push(ms);
    this.t += ms;
    await Promise.resolve();
  }
  wake() {}
}

/** Anti-ban settings with every limit relaxed, then selectively tightened by `overrides`. */
export function mkSettings(overrides = {}) {
  return normalizeSettings({
    enabled: true, minDelayMs: 0, maxDelayMs: 0, perMinute: 120, perHour: 5000, perDay: 50000,
    perDestPerMinute: 60, warmup: false, maxQueue: 1000, maxQueueAgeMin: 30, ...overrides,
  });
}

export function makeConfig(extraEnv = {}) {
  return loadConfig({
    skipEnvFile: true,
    dataDir: tmpDir(),
    env: { TELEGRAM_API_ID: '12345', TELEGRAM_API_HASH: 'a'.repeat(32), DASHBOARD_USER: 'test-user', DASHBOARD_PASSWORD: 'test-dashboard-password', ...extraEnv },
  });
}

/** The dashboard sign-in credentials makeConfig() sets up, for tests that sign in through the gate. */
export const DASH_LOGIN = { userId: 'test-user', password: 'test-dashboard-password' };

export function makeStore(config) {
  return new Store({ file: config.storeFile, cipher: makeCipher(config.sessionSecret) });
}

/**
 * A stand-in for GramJS's TelegramClient that follows the same callback contract as the real
 * `start()` / `signInUserWithQrCode()` (read from node_modules/telegram/client/auth.js).
 * Valid phone code: 12345. 2FA password (when enabled): "secret".
 */
export class FakeClient {
  static created = [];

  constructor(sessionString = '', opts = {}) {
    this.sessionString = sessionString;
    this.opts = opts;
    this.connected = false;
    this.destroyed = false;
    this.authorized = sessionString.startsWith('SESSION-');
    this.handlers = [];
    this.sent = [];
    this.session = { save: () => `SESSION-${opts.userId ?? '1001'}` };
    this.calls = [];
    FakeClient.created.push(this);
  }

  async connect() {
    this.connected = true;
  }
  async disconnect() {
    this.connected = false;
  }
  async destroy() {
    this.destroyed = true;
  }
  async checkAuthorization() {
    return this.authorized;
  }
  addEventHandler(cb, builder) {
    this.handlers.push({ cb, builder });
  }
  removeEventHandler(cb) {
    this.handlers = this.handlers.filter((h) => h.cb !== cb);
  }
  async getDialogs() {
    return [];
  }
  async invoke(req) {
    this.calls.push(req?.className ?? 'unknown');
    return {};
  }
  async getMe() {
    return { id: BigInt(this.opts.userId ?? 1001), phone: '14155550123', username: 'alice', firstName: 'Alice', lastName: 'Test' };
  }

  async #checkPassword(p) {
    for (;;) {
      let pw;
      try {
        pw = await p.password('my hint');
      } catch (e) {
        pw = '';
      }
      if (pw === 'secret') return;
      if (await p.onError(Object.assign(new Error('x'), { errorMessage: 'PASSWORD_HASH_INVALID' }))) throw new Error('AUTH_USER_CANCEL');
    }
  }

  async start(p) {
    await this.connect();
    const phone = await p.phoneNumber();
    if (phone === '+10000000000') {
      if (await p.onError(Object.assign(new Error('x'), { errorMessage: 'PHONE_NUMBER_INVALID' }))) throw new Error('AUTH_USER_CANCEL');
    }
    if (phone === '+19999999999') {
      // not registered -> real client would call firstAndLastNames then SignUp
      try {
        await p.firstAndLastNames();
      } catch (e) {
        if (await p.onError(e)) throw new Error('AUTH_USER_CANCEL');
      }
    }
    for (;;) {
      let code = '';
      try {
        code = await p.phoneCode(true);
      } catch {
        /* cancelled */
      }
      if (code === '12345') break;
      if (await p.onError(Object.assign(new Error('x'), { errorMessage: 'PHONE_CODE_INVALID' }))) throw new Error('AUTH_USER_CANCEL');
    }
    if (this.opts.twoFactor) await this.#checkPassword(p);
    this.authorized = true;
  }

  async signInUserWithQrCode(creds, p) {
    // Telegram rotates the token; the scan arrives later.
    await p.qrCode({ token: Buffer.from('first-token'), expires: 0 });
    if (this.opts.qrRefresh) await p.qrCode({ token: Buffer.from('second-token'), expires: 0 });
    await new Promise((r) => (this.scan = r));
    if (this.opts.twoFactor) await this.#checkPassword(p);
    this.authorized = true;
    return { id: BigInt(this.opts.userId ?? 1001), phone: '14155550123', username: 'alice', firstName: 'Alice', lastName: 'Test' };
  }
}

export function makeFactory(opts = {}) {
  return (session) => new FakeClient(session, opts);
}

export function makeStack({ factoryOpts = {}, env = {}, managerOpts = {} } = {}) {
  const config = makeConfig(env);
  const store = makeStore(config);
  const activity = new Activity();
  const manager = new AccountManager({ config, store, activity, clientFactory: makeFactory(factoryOpts), log: quiet, startStaggerMs: [0, 0], ...managerOpts });
  const apiSetup = new ApiSetup({
    config,
    store,
    log: quiet,
    portalFactory: () => {
      throw new Error('tests must never contact my.telegram.org: inject a fake portal (stack.apiSetup.portalFactory = …)');
    },
  });
  return { config, store, activity, manager, apiSetup };
}

export async function startServer(stack, { log = quiet } = {}) {
  const app = createApp({ ...stack, log });
  const server = await listen(app, { host: '127.0.0.1', port: 0 });
  const base = `http://127.0.0.1:${server.address().port}`;
  return { app, server, base, close: () => new Promise((r) => { server.closeAllConnections?.(); server.close(r); }) };
}

/**
 * Two accounts, both running, whose Telegram clients can send and whose chat lists you choose:
 * `dialogs.A` / `dialogs.B` (arrays of { id, title }). Events are injected with `hear('A'|'B', chatId, text, extra)`.
 *
 * Besides `sent` (forwardMessages calls) the fake clients record what a copy between accounts uses:
 * `texts` (sendMessage), `files` (sendFile) and `downloads` (downloadMedia, by message id). Set `behave.download`
 * to a function (msg, key) => Buffer | throws, to change what a download does (`behave.thumb` does the same for preview
 * pictures, which are recorded in `thumbs`).
 */
export async function makeTwoAccountStack({ dialogs = {}, managerOpts = {}, env = {}, third = false } = {}) {
  const stack = makeStack({ managerOpts, env });
  const { store, manager } = stack;
  const A = store.upsertAccount({ userId: 1, phone: '+1', username: 'a', name: 'Nothing', session: 'SESSION-A' });
  const B = store.upsertAccount({ userId: 2, phone: '+2', username: 'b', name: 'Coders', session: 'SESSION-B' });
  const C = third ? store.upsertAccount({ userId: 3, phone: '+3', username: 'c', name: 'Third', session: 'SESSION-C' }) : null;
  const sent = { A: [], B: [], C: [] };
  const texts = { A: [], B: [], C: [] };
  const files = { A: [], B: [], C: [] };
  const downloads = { A: [], B: [], C: [] };
  const thumbs = { A: [], B: [], C: [] }; // preview pictures asked for (downloadMedia with a `thumb`), apart from the files themselves
  const behave = { download: null, thumb: null };
  let outId = 7000;
  manager.clientFactory = (session) => {
    const key = session.slice(-1);
    const c = new FakeClient(session);
    c.getDialogs = async () => (dialogs[key] ?? []).map((d) => ({ id: d.id, title: d.title, entity: { className: 'User', bot: true } }));
    c.getInputEntity = async (id) => ({ peer: String(id) });
    c.forwardMessages = async (peer, opts) => {
      sent[key].push({ to: peer.peer, ids: opts.messages.map((m) => m.id) });
      return [opts.messages.map((m) => ({ id: m.id + 5000 }))];
    };
    c.sendMessage = async (peer, opts) => {
      texts[key].push({ to: peer.peer, ...opts });
      return { id: ++outId };
    };
    c.sendFile = async (peer, opts) => {
      files[key].push({ to: peer.peer, ...opts });
      return Array.isArray(opts.file) ? opts.file.map(() => ({ id: ++outId })) : { id: ++outId };
    };
    c.downloadMedia = async (msg, opts = {}) => {
      if (opts.thumb) {
        thumbs[key].push({ id: msg.id, size: opts.thumb });
        if (behave.thumb) return behave.thumb(msg, key);
        return Buffer.from(`thumb-of-${msg.id}`);
      }
      downloads[key].push(msg.id);
      if (behave.download) return behave.download(msg, key);
      return Buffer.from(`bytes-of-${msg.id}`);
    };
    return c;
  };
  await manager.startAll();
  const clientOf = (key) => FakeClient.created.findLast((c) => c.sessionString === `SESSION-${key}` && c.handlers.length);
  let n = 100;
  const hear = (key, chatId, text = 'hi', extra = {}) =>
    clientOf(key).handlers[0].cb({ message: { id: ++n, chatId: BigInt(chatId), message: text, media: null, groupedId: null, ...extra } });
  return { ...stack, A, B, C, sent, texts, files, downloads, thumbs, behave, hear, clientOf };
}
