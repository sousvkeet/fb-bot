import crypto from 'node:crypto';
import QRCode from 'qrcode';
import { TelegramClient, Api } from 'telegram';
import { Logger } from 'telegram/extensions/index.js';
import { StringSession } from 'telegram/sessions/index.js';
import { shortLinkFor } from './amznLink.js';
import { browserPosterFor } from './facebookBrowser.js';
import { Governor, classifySendError } from './antiban.js';
import { apiConfigured } from './config.js';
import { HttpError } from './errors.js';
import { Forwarder, describeError } from './forwarder.js';
import { ValidationError, senderOf } from './rules.js';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

export function defaultClientFactory(config) {
  return (sessionString = '') => {
    const client = new TelegramClient(new StringSession(sessionString), config.apiId, config.apiHash, {
      connectionRetries: 5,
      autoReconnect: true,
      // 0 = never sleep through a flood wait silently: every one is surfaced so the Governor can
      // pause the account (and slow down afterwards) instead of GramJS quietly retrying.
      floodSleepThreshold: 0,
      // These show up under Settings → Devices in Telegram, so the user can recognise the session.
      deviceModel: 'Telegram Auto-Forward',
      appVersion: '1.0.0',
      baseLogger: new Logger('error'), // passed at construction so GramJS's version banner is silenced too
    });
    return client;
  };
}

export function normalizePhone(raw) {
  const cleaned = String(raw ?? '').replace(/[\s\-().]/g, '');
  const m = /^\+?(\d{7,15})$/.exec(cleaned);
  if (!m) throw new ValidationError('Enter the phone number in international format, e.g. +14155550123.');
  return `+${m[1]}`;
}

const AUTH_ERRORS = {
  PHONE_NUMBER_INVALID: 'That phone number is not valid. Use international format, e.g. +14155550123.',
  PHONE_NUMBER_BANNED: 'Telegram has banned this phone number.',
  PHONE_NUMBER_FLOOD: 'Too many login attempts for this number. Try again later.',
  PHONE_CODE_INVALID: 'That code is wrong. Check it and try again.',
  PHONE_CODE_EMPTY: 'Enter the login code.',
  PHONE_CODE_EXPIRED: 'The code expired. Start again to get a new one.',
  PASSWORD_HASH_INVALID: 'Wrong two-step verification password.',
  API_ID_INVALID: "Telegram rejected this server's API credentials. Check TELEGRAM_API_ID / TELEGRAM_API_HASH in .env.",
  API_ID_PUBLISHED_FLOOD: "This server's API credentials are temporarily limited by Telegram. Try again later.",
};
// Errors where we simply ask the user to try again instead of aborting the login.
const RECOVERABLE = new Set(['PHONE_CODE_INVALID', 'PHONE_CODE_EMPTY', 'PASSWORD_HASH_INVALID', 'Code is empty', 'Password is empty']);
// Errors that mean the stored session is dead for good.
const SESSION_DEAD = new Set(['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'SESSION_EXPIRED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN', 'AUTH_KEY_DUPLICATED']);

function errorKey(err) {
  return err?.errorMessage || err?.message || '';
}

export function friendlyAuthError(err) {
  const key = errorKey(err);
  if (AUTH_ERRORS[key]) return AUTH_ERRORS[key];
  if (err?.seconds) return `Telegram asks you to wait ${err.seconds}s before trying again.`;
  if (key === 'Account has 2FA enabled.') return 'This account has two-step verification enabled.';
  return key || 'Login failed.';
}

function canPost(e) {
  if (e.className === 'User') return !e.deleted;
  if (e.left || e.deactivated) return false;
  if (e.className === 'Channel' && e.broadcast) return Boolean(e.creator || e.adminRights?.postMessages);
  return Boolean(e.creator || e.adminRights || !e.defaultBannedRights?.sendMessages);
}

export function describeDialog(d) {
  const e = d.entity ?? {};
  let type = 'chat';
  if (e.className === 'User') type = e.bot ? 'bot' : 'user';
  else if (e.className === 'Channel') type = e.megagroup ? 'group' : 'channel';
  else if (e.className === 'Chat') type = 'group';
  const self = Boolean(e.self);
  return {
    id: String(d.id),
    title: self ? 'Saved Messages' : d.title || d.name || String(d.id),
    type: self ? 'saved' : type,
    username: e.username ?? null,
    canPost: canPost(e),
  };
}

async function quietly(fn) {
  try {
    await fn();
  } catch {
    /* best effort */
  }
}

const MAX_ATTEMPTS = 5;
const FINISHED_ATTEMPT_TTL_MS = 2 * 60_000;

// ---------------------------------------------------------------------------
// AccountManager
// ---------------------------------------------------------------------------

export class AccountManager {
  #runners = new Map(); // accountId -> { client, forwarder, health }
  #status = new Map(); // accountId -> { state, error }
  #retries = new Map(); // accountId -> { n, timer }
  #attempts = new Map();
  #dialogCache = new Map();
  #governors = new Map(); // accountId -> Governor (outlives reconnects)
  #persistTimers = new Map();

  constructor({
    config,
    store,
    activity,
    clientFactory,
    log = console,
    qrTtlMs = 5 * 60_000,
    phoneTtlMs = 10 * 60_000,
    healthMs = 2 * 60_000,
    startStaggerMs = [1000, 4000], // spread reconnects of many accounts instead of connecting all at once
    forwarderOpts = {},
    governorOpts = {},
    shortLink = null,
    postToFacebook = null,
  }) {
    this.config = config;
    this.store = store;
    this.activity = activity;
    this.clientFactory = clientFactory ?? defaultClientFactory(config);
    this.log = log;
    this.qrTtlMs = qrTtlMs;
    this.phoneTtlMs = phoneTtlMs;
    this.healthMs = healthMs;
    this.startStaggerMs = startStaggerMs;
    this.forwarderOpts = forwarderOpts;
    this.governorOpts = governorOpts;
    this.shortLink = shortLink ?? shortLinkFor(store); // makes Amazon short links for routes set to send them
    this.postToFacebook = postToFacebook ?? browserPosterFor(store); // posts to the owner's Facebook profile for routes set to also post there
  }

  // ---- public: accounts ----------------------------------------------------

  listAccounts() {
    return this.store.listAccounts().map((a) => ({
      ...a,
      status: this.#status.get(a.id) ?? { state: a.enabled ? 'offline' : 'disabled', error: null },
      antiban: this.antibanStatus(a.id),
      listening: this.#runners.get(a.id)?.forwarder.listening() ?? null,
    }));
  }

  /** Live anti-ban picture for one account: usage vs. limits, cooldown, warm-up, queue. */
  antibanStatus(id) {
    const runner = this.#runners.get(id);
    return { ...this.#governor(id).snapshot(), ...(runner ? runner.forwarder.snapshot() : { queued: 0, oldestMs: 0 }) };
  }

  #governor(id) {
    let g = this.#governors.get(id);
    if (!g) {
      const account = this.store.getAccount(id);
      g = new Governor({
        getSettings: () => this.store.getAntiban(),
        sessionStartedAt: account?.sessionStartedAt ?? account?.createdAt,
        state: this.store.getAntibanState(id),
        onChange: (kind) => (kind === 'critical' ? this.#persistGovernor(id) : this.#schedulePersist(id)),
        ...this.governorOpts,
      });
      this.#governors.set(id, g);
    }
    return g;
  }

  #persistGovernor(id) {
    clearTimeout(this.#persistTimers.get(id));
    this.#persistTimers.delete(id);
    const g = this.#governors.get(id);
    if (g && this.store.getAccount(id)) this.store.setAntibanState(id, g.exportState());
  }

  #schedulePersist(id) {
    if (this.#persistTimers.has(id)) return;
    const t = setTimeout(() => this.#persistGovernor(id), 5000);
    t.unref();
    this.#persistTimers.set(id, t);
  }

  /**
   * The classic mix-up: a route belongs to account A, but its source chat is talking to account B (a bot or a person
   * you only ever messaged from B). A hears nothing from the source, B does, so the route can never fire.
   * Returns where the messages really arrive, or null when there is nothing to point out.
   */
  ruleHint(rule) {
    if (!rule?.enabled) return null;
    const own = this.#runners.get(rule.accountId);
    if (!own) return null; // not running: its status already says why
    if (rule.sources.some((s) => own.forwarder.lastHeard(s.id))) return null;
    const listeningSince = own.forwarder.listening().since;
    for (const [accountId, runner] of this.#runners) {
      if (accountId === rule.accountId) continue;
      // only count messages that arrived while the route's own account was already listening, or it simply missed them
      const chat = rule.sources.find((s) => (runner.forwarder.lastHeard(s.id) ?? 0) >= listeningSince);
      if (chat) return { kind: 'other_account', accountId, label: this.store.getAccount(accountId)?.label ?? 'another account', chat: { id: chat.id, title: chat.title } };
    }
    return null;
  }

  /**
   * Move a route to another account. The new account must be able to see every source and destination chat
   * (a bot, for instance, only exists for an account that has started it), otherwise the route would silently fail.
   */
  async moveRule(ruleId, accountId, { keepPosting = false } = {}) {
    const rule = this.store.getRule(ruleId);
    if (!rule) throw new HttpError(404, 'Route not found.');
    const target = this.store.getAccount(String(accountId ?? ''));
    if (!target) throw new ValidationError('Choose one of your accounts.');
    if (target.id === rule.accountId) return rule;
    const items = await this.dialogs(target.id, { refresh: true });
    const visible = new Set(items.map((c) => c.id));
    // `keepPosting`: only the reading side moves, the account that posts stays. Otherwise the whole route moves.
    // Chats that another account posts to were checked against that account when the route was made; they stay its business.
    const poster = senderOf(rule);
    const postsElsewhere = keepPosting || (rule.destAccountId && rule.destAccountId !== target.id);
    const missing = [...rule.sources, ...(postsElsewhere ? [] : rule.destinations)].filter((c) => !visible.has(c.id));
    if (missing.length) {
      const names = [...new Set(missing.map((c) => c.title || c.id))].slice(0, 3).join(', ');
      throw new ValidationError(`${target.label} can't see ${names}. Open ${missing.length > 1 ? 'those chats' : 'that chat'} from ${target.label} in Telegram first (for a bot, press Start), then try again.`);
    }
    return this.store.updateRule(rule.id, keepPosting ? { accountId: target.id, destAccountId: poster } : { accountId: target.id });
  }

  ruleStats(ruleId, accountId) {
    return this.#runners.get(accountId)?.forwarder.getStats(ruleId) ?? { forwarded: 0, failed: 0, lastAt: null };
  }

  async startAll() {
    const [lo, hi] = this.startStaggerMs;
    let offset = 0;
    await Promise.allSettled(
      this.store.listAccounts().map((a, i) => {
        if (i > 0) offset += lo + Math.random() * (hi - lo);
        return offset > 0 ? new Promise((r) => setTimeout(r, offset)).then(() => this.startAccount(a.id)) : this.startAccount(a.id);
      }),
    );
  }

  async startAccount(id) {
    const account = this.store.getAccount(id);
    if (!account) return;
    await this.stopAccount(id);
    if (!account.enabled) return this.#setState(id, 'disabled');
    if (account.loggedOut) return this.#setState(id, 'logged_out', 'Session ended in Telegram — log in again.');
    if (!apiConfigured(this.config)) return this.#setState(id, 'error', 'Server API credentials are not configured (.env).');

    this.#setState(id, 'connecting');
    let client;
    try {
      client = this.clientFactory(this.store.getSession(id));
      await client.connect();
      if (!(await client.checkAuthorization())) {
        await quietly(() => client.destroy());
        return this.#markLoggedOut(id);
      }
      await this.#activate(id, client);
    } catch (err) {
      if (client) await quietly(() => client.destroy());
      if (SESSION_DEAD.has(errorKey(err))) return this.#markLoggedOut(id);
      this.log.warn(`[${id}] connect failed: ${describeError(err)}`);
      this.#setState(id, 'error', describeError(err));
      this.#scheduleRetry(id);
    }
  }

  async stopAccount(id, { persist = true } = {}) {
    const retry = this.#retries.get(id);
    if (retry) clearTimeout(retry.timer);
    this.#retries.delete(id);
    this.#persistGovernor(id);

    const runner = this.#runners.get(id);
    if (!runner) return;
    this.#runners.delete(id);
    clearInterval(runner.health);
    runner.forwarder.detach();
    if (persist) await quietly(() => this.store.setSession(id, runner.client.session.save()));
    await quietly(() => runner.client.disconnect());
    await quietly(() => runner.client.destroy());
  }

  async stopAll() {
    for (const att of this.#attempts.values()) this.#abort(att);
    await Promise.allSettled([...this.#runners.keys()].map((id) => this.stopAccount(id)));
  }

  async reconnect(id) {
    this.#retries.delete(id);
    await this.startAccount(id);
  }

  async setEnabled(id, enabled) {
    const account = this.store.updateAccount(id, { enabled });
    if (!account) return null;
    if (enabled) await this.startAccount(id);
    else {
      await this.stopAccount(id);
      this.#setState(id, 'disabled');
    }
    return account;
  }

  /** Log the account out of Telegram (revokes the session) and forget it. */
  async removeAccount(id) {
    const runner = this.#runners.get(id);
    if (runner) await quietly(() => runner.client.invoke(new Api.auth.LogOut()));
    await this.stopAccount(id, { persist: false });
    this.#status.delete(id);
    this.#dialogCache.delete(id);
    clearTimeout(this.#persistTimers.get(id));
    this.#persistTimers.delete(id);
    this.#governors.delete(id);
    return this.store.removeAccount(id);
  }

  async dialogs(id, { refresh = false } = {}) {
    const runner = this.#runners.get(id);
    if (!runner) throw new HttpError(409, 'This account is not connected right now.');
    const cached = this.#dialogCache.get(id);
    // Loading the whole dialog list is one of the calls Telegram rate-limits hardest: cache it, and
    // even an explicit refresh is honoured at most every 10 s.
    if (cached && Date.now() - cached.at < (refresh ? 10_000 : 30_000)) return cached.items;
    let dialogs;
    try {
      dialogs = await runner.client.getDialogs({ limit: 500 });
    } catch (err) {
      const c = classifySendError(err);
      if (c.kind === 'flood') {
        this.#governor(id).noteFlood(c.seconds);
        throw new HttpError(429, `Telegram asks to wait ${c.seconds}s before the chat list can be loaded again.`);
      }
      throw err;
    }
    const items = dialogs.map(describeDialog);
    this.#dialogCache.set(id, { at: Date.now(), items });
    return items;
  }

  // ---- public: login attempts ----------------------------------------------

  beginQr() {
    const att = this.#newAttempt('qr', this.qrTtlMs);
    this.#run(att, () => this.#runQr(att));
    return this.#view(att);
  }

  beginPhone(rawPhone) {
    const phone = normalizePhone(rawPhone);
    const att = this.#newAttempt('phone', this.phoneTtlMs);
    att.phone = phone;
    this.#run(att, () => this.#runPhone(att));
    return this.#view(att);
  }

  getAttempt(id) {
    const att = this.#attempts.get(id);
    if (!att) throw new HttpError(404, 'Login attempt not found or expired.');
    return this.#view(att);
  }

  submit(id, kind, raw) {
    const att = this.#attempts.get(id);
    if (!att) throw new HttpError(404, 'Login attempt not found or expired.');
    if (att.pending?.kind !== kind) throw new HttpError(409, 'Not waiting for that right now.');

    let value;
    if (kind === 'code') {
      value = String(raw ?? '').replace(/[\s-]/g, '');
      if (!/^\d{4,8}$/.test(value)) throw new ValidationError('The login code is 5 digits.');
    } else {
      value = String(raw ?? '');
      if (!value || value.length > 256) throw new ValidationError('Enter your two-step verification password.');
    }
    const { resolve } = att.pending;
    att.pending = null;
    att.error = null;
    att.status = 'verifying';
    resolve(value);
    return this.#view(att);
  }

  cancel(id) {
    const att = this.#attempts.get(id);
    if (!att) return;
    this.#abort(att);
    this.#attempts.delete(id);
  }

  // ---- internals: running accounts ------------------------------------------

  #setState(id, state, error = null) {
    this.#status.set(id, { state, error });
  }

  async #activate(id, client) {
    const forwarder = new Forwarder({
      accountId: id,
      client,
      store: this.store,
      activity: this.activity,
      governor: this.#governor(id),
      getSettings: () => this.store.getAntiban(),
      onFatal: () => this.#markLoggedOut(id).catch(() => {}),
      relay: (postingId, item) => this.#relay(postingId, item),
      maxCopyBytes: this.config.copyMaxBytes,
      shorten: this.shortLink,
      postToFacebook: this.postToFacebook,
      log: this.log,
      ...this.forwarderOpts,
    });
    forwarder.attach();
    const health = setInterval(() => this.#healthCheck(id), this.healthMs);
    health.unref();
    this.#runners.set(id, { client, forwarder, health });
    this.#retries.delete(id);
    this.#setState(id, 'online');
    forwarder.warm(); // fire and forget: lets destinations resolve after a restart
  }

  /** A route reads on one account and posts with another: hand the message to the posting account's queue. */
  #relay(postingId, item) {
    const label = this.store.getAccount(postingId)?.label ?? 'The other account';
    const poster = this.#runners.get(postingId);
    if (!poster) return { ok: false, reason: `${label} isn't connected right now, so the message couldn't be copied to it.` };
    return poster.forwarder.accept(item) ? { ok: true } : { ok: false, reason: `${label} is stopping, so the message couldn't be copied to it.` };
  }

  async #healthCheck(id) {
    const runner = this.#runners.get(id);
    if (!runner) return;
    try {
      if (!runner.client.connected) throw new Error('Disconnected — reconnecting…');
      await runner.client.invoke(new Api.updates.GetState());
      this.#setState(id, 'online');
    } catch (err) {
      if (SESSION_DEAD.has(errorKey(err))) await this.#markLoggedOut(id);
      else this.#setState(id, 'offline', describeError(err));
    }
  }

  async #markLoggedOut(id) {
    this.store.updateAccount(id, { loggedOut: true });
    await this.stopAccount(id, { persist: false });
    this.#setState(id, 'logged_out', 'Session ended in Telegram — log in again.');
  }

  #scheduleRetry(id) {
    const prev = this.#retries.get(id) ?? { n: 0 };
    const delay = Math.min(30_000 * 2 ** prev.n, 5 * 60_000);
    const timer = setTimeout(() => this.startAccount(id), delay);
    timer.unref();
    this.#retries.set(id, { n: prev.n + 1, timer });
  }

  // ---- internals: login attempts --------------------------------------------

  #newAttempt(method, ttlMs) {
    if ([...this.#attempts.values()].filter((a) => !a.done).length >= MAX_ATTEMPTS) {
      throw new HttpError(429, 'Too many logins in progress. Finish or cancel one first.');
    }
    if (!apiConfigured(this.config)) {
      throw new HttpError(
        503,
        'This server has no Telegram app credentials yet. Run the one-time setup in the dashboard (or set TELEGRAM_API_ID and TELEGRAM_API_HASH in .env). Users logging in are never asked for them.',
      );
    }
    const att = {
      id: crypto.randomUUID(),
      method,
      status: 'starting',
      error: null,
      qr: null,
      phone: null,
      codeViaApp: null,
      passwordHint: '',
      accountId: null,
      pending: null,
      client: null,
      cancelled: false,
      fatal: false,
      done: false,
      expiresAt: Date.now() + ttlMs,
      timers: [],
    };
    att.timers.push(
      setTimeout(() => {
        if (!att.done) {
          att.error = 'This login expired. Start again.';
          att.fatal = true;
          this.#abort(att);
          att.status = 'expired';
        }
      }, ttlMs),
    );
    this.#attempts.set(att.id, att);
    return att;
  }

  #view(att) {
    return {
      id: att.id,
      method: att.method,
      status: att.status,
      error: att.error,
      qr: att.status === 'qr' ? att.qr : null,
      phone: att.phone,
      codeViaApp: att.codeViaApp,
      passwordHint: att.passwordHint,
      accountId: att.accountId,
      expiresAt: att.expiresAt,
    };
  }

  #abort(att) {
    att.cancelled = true;
    att.done = true;
    att.timers.forEach(clearTimeout);
    att.pending?.reject(new Error('AUTH_USER_CANCEL'));
    att.pending = null;
    if (att.status !== 'success') {
      att.status = 'cancelled';
      const c = att.client;
      att.client = null;
      if (c) quietly(async () => { await c.disconnect(); await c.destroy(); });
    }
  }

  #ask(att, kind, hint) {
    return new Promise((resolve, reject) => {
      att.pending = { kind, resolve, reject };
      att.status = kind === 'code' ? 'awaiting_code' : 'awaiting_password';
      if (kind === 'password') att.passwordHint = hint || '';
    });
  }

  #onAuthError(att, err) {
    if (att.cancelled) return true;
    att.error = friendlyAuthError(err);
    if (RECOVERABLE.has(errorKey(err))) return false; // GramJS will ask again
    att.fatal = true;
    return true;
  }

  async #run(att, fn) {
    try {
      await fn();
    } catch (err) {
      if (att.status === 'success' || att.cancelled) return;
      if (!att.fatal) att.error = friendlyAuthError(err);
      att.status = 'error';
      att.done = true;
      this.log.warn(`[login ${att.id.slice(0, 8)}] ${att.error}`);
      const c = att.client;
      att.client = null;
      if (c) await quietly(async () => { await c.disconnect(); await c.destroy(); });
    } finally {
      att.timers.forEach(clearTimeout);
      att.done = true;
      const t = setTimeout(() => this.#attempts.delete(att.id), FINISHED_ATTEMPT_TTL_MS);
      t.unref();
    }
  }

  async #runQr(att) {
    const client = this.clientFactory('');
    att.client = client;
    await client.connect();
    const user = await client.signInUserWithQrCode(
      { apiId: this.config.apiId, apiHash: this.config.apiHash },
      {
        // Called again each time Telegram rotates the token (~every 30 s) until the user scans.
        qrCode: async ({ token }) => {
          if (att.cancelled) return;
          const url = `tg://login?token=${token.toString('base64url')}`;
          att.qr = await QRCode.toDataURL(url, { margin: 2, width: 288, errorCorrectionLevel: 'M' });
          if (att.status === 'starting' || att.status === 'qr') att.status = 'qr';
        },
        password: (hint) => this.#ask(att, 'password', hint),
        onError: async (err) => this.#onAuthError(att, err),
      },
    );
    await this.#finish(att, client, user);
  }

  async #runPhone(att) {
    const client = this.clientFactory('');
    att.client = client;
    await client.start({
      phoneNumber: async () => att.phone,
      phoneCode: async (viaApp) => {
        att.codeViaApp = Boolean(viaApp);
        return this.#ask(att, 'code');
      },
      password: (hint) => this.#ask(att, 'password', hint),
      // Never auto-create a Telegram account for an unregistered number.
      firstAndLastNames: async () => {
        throw new Error('This number is not registered on Telegram. Create the account in the official Telegram app first.');
      },
      onError: async (err) => this.#onAuthError(att, err),
    });
    await this.#finish(att, client, await client.getMe());
  }

  async #finish(att, client, user) {
    const me = user?.id ? user : await client.getMe();
    const account = this.store.upsertAccount({
      userId: String(me.id),
      phone: me.phone ? `+${me.phone}` : att.phone,
      username: me.username ?? null,
      name: [me.firstName, me.lastName].filter(Boolean).join(' '),
      session: client.session.save(),
    });
    // If this Telegram user was already connected, replace the old client (don't overwrite the new session).
    await this.stopAccount(account.id, { persist: false });
    this.#governors.get(account.id)?.setSessionStart(account.sessionStartedAt); // new session → warm-up restarts
    att.client = null; // ownership moves to the runner
    await this.#activate(account.id, client);
    att.accountId = account.id;
    att.status = 'success';
    att.qr = null;
  }
}
