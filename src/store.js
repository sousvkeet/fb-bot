import fs from 'node:fs';
import crypto from 'node:crypto';
import { defaultAmazonSettings, normalizeAmazonSettings } from './amazon.js';
import { defaultSettings, normalizeSettings } from './antiban.js';
import { findLoopConflict, migrateFacebookRule, normalizeRule, ValidationError } from './rules.js';

/** The data file exists but can't be used. Nothing has been modified. */
export class StoreError extends Error {
  constructor(message) {
    super(message);
    this.name = 'StoreError';
  }
}

/**
 * JSON-file persistence for accounts (session strings encrypted at rest) and rules.
 * Writes are crash-safe (tmp file, fsync, atomic rename) and the file is chmod 600.
 */
export class Store {
  #file;
  #cipher;
  #data;

  constructor({ file, cipher }) {
    this.#file = file;
    this.#cipher = cipher;
    this.#data = { version: 1, accounts: [], rules: [], settings: { antiban: defaultSettings(), amazon: defaultAmazonSettings(), tunnel: defaultTunnelSettings(), network: defaultNetworkSettings() }, apiCredentials: null, amznSession: null, facebookAccounts: [], fbCapture: null, fbTokens: {} };
    if (fs.existsSync(file)) {
      let parsed;
      try {
        parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('top level is not an object');
        if ((parsed.accounts !== undefined && !Array.isArray(parsed.accounts)) || (parsed.rules !== undefined && !Array.isArray(parsed.rules))) {
          throw new Error('"accounts" and "rules" must be lists');
        }
      } catch (e) {
        throw new StoreError(
          `Can't read ${file}: ${e.message}. Nothing was changed and the app will not start with an empty store (that would overwrite your accounts). ` +
            'Fix the file, or restore the newest copy from the backups folder next to it, then start again.',
        );
      }
      let antiban;
      try {
        antiban = normalizeSettings(parsed.settings?.antiban ?? {});
      } catch {
        antiban = defaultSettings(); // never refuse to boot over a bad settings block
      }
      let amazon;
      try {
        amazon = normalizeAmazonSettings(parsed.settings?.amazon ?? {});
      } catch {
        amazon = defaultAmazonSettings();
      }
      let tunnel;
      try {
        tunnel = normalizeTunnelSettings(parsed.settings?.tunnel ?? {}, defaultTunnelSettings());
      } catch {
        tunnel = defaultTunnelSettings(); // a bad relay block must not stop the bot from booting
      }
      let network;
      try {
        network = normalizeNetworkSettings(parsed.settings?.network ?? {}, defaultNetworkSettings());
      } catch {
        network = defaultNetworkSettings();
      }
      // A store written before accounts existed carries one Facebook blob: it becomes the single account of the
      // list, and rules that said "also post to Facebook" pick up that account's id.
      let fbAccounts = Array.isArray(parsed.facebookAccounts)
        ? parsed.facebookAccounts.filter((a) => a && typeof a.id === 'string' && a.encrypted === true && typeof a.data === 'string')
        : [];
      if (!fbAccounts.length && parsed.facebook?.encrypted === true && typeof parsed.facebook?.data === 'string') {
        fbAccounts = [{ id: crypto.randomUUID(), encrypted: true, data: parsed.facebook.data }];
      }
      const firstFbId = fbAccounts[0]?.id ?? null;
      this.#data = {
        version: 1,
        accounts: parsed.accounts ?? [],
        rules: (parsed.rules ?? []).map((r) => migrateFacebookRule(r, firstFbId)),
        settings: { antiban, amazon, tunnel, network },
        apiCredentials: parsed.apiCredentials ?? null,
        amznSession: parsed.amznSession ?? null,
        facebookAccounts: fbAccounts,
        fbCapture: parsed.fbCapture ?? null,
        fbTokens: parsed.fbTokens && typeof parsed.fbTokens === 'object' ? parsed.fbTokens : {},
      };
    }
  }

  #save() {
    const tmp = `${this.#file}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeSync(fd, JSON.stringify(this.#data, null, 2));
      fs.fsyncSync(fd); // data is on disk before the rename makes it visible
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.#file);
  }

  // ---- accounts -----------------------------------------------------------

  /** Account metadata without the session string. */
  static publicAccount(a) {
    const { session, antibanState, ...rest } = a; // eslint-disable-line no-unused-vars
    return rest;
  }

  listAccounts() {
    return this.#data.accounts.map(Store.publicAccount);
  }

  getAccount(id) {
    const a = this.#data.accounts.find((x) => x.id === id);
    return a ? Store.publicAccount(a) : null;
  }

  getSession(id) {
    const a = this.#data.accounts.find((x) => x.id === id);
    return a ? this.#cipher.decrypt(a.session) : null;
  }

  /**
   * Ids of accounts whose session can't be decrypted with the current SESSION_SECRET. Checked at boot:
   * a wrong key must stop the app loudly instead of looking like every account got logged out.
   */
  undecryptableAccounts() {
    return this.#data.accounts.filter((a) => {
      try {
        this.#cipher.decrypt(a.session);
        return false;
      } catch {
        return true;
      }
    }).map((a) => a.id);
  }

  /** Insert, or replace the session when the same Telegram user logs in again. */
  upsertAccount({ userId, phone, username, name, session }) {
    const encrypted = this.#cipher.encrypt(session);
    let a = this.#data.accounts.find((x) => x.userId === String(userId));
    if (a) {
      Object.assign(a, { phone, username, name, session: encrypted, enabled: true, loggedOut: false, sessionStartedAt: Date.now() });
    } else {
      a = {
        id: crypto.randomUUID(),
        userId: String(userId),
        label: name || (username ? `@${username}` : phone) || `Account ${this.#data.accounts.length + 1}`,
        phone,
        username,
        name,
        enabled: true,
        loggedOut: false,
        createdAt: Date.now(),
        sessionStartedAt: Date.now(),
        session: encrypted,
      };
      this.#data.accounts.push(a);
    }
    this.#save();
    return Store.publicAccount(a);
  }

  setSession(id, session) {
    const a = this.#data.accounts.find((x) => x.id === id);
    if (!a) return;
    a.session = this.#cipher.encrypt(session);
    this.#save();
  }

  updateAccount(id, patch) {
    const a = this.#data.accounts.find((x) => x.id === id);
    if (!a) return null;
    if (patch.label !== undefined) {
      const label = String(patch.label).trim().slice(0, 60);
      if (!label) throw new ValidationError('Label can\'t be empty.');
      a.label = label;
    }
    if (patch.enabled !== undefined) a.enabled = Boolean(patch.enabled);
    if (patch.loggedOut !== undefined) a.loggedOut = Boolean(patch.loggedOut);
    this.#save();
    return Store.publicAccount(a);
  }

  removeAccount(id) {
    const before = this.#data.accounts.length;
    this.#data.accounts = this.#data.accounts.filter((x) => x.id !== id);
    // routes that read on it, and routes that only post with it: neither can work without the account
    this.#data.rules = this.#data.rules.filter((r) => r.accountId !== id && r.destAccountId !== id);
    if (this.#data.accounts.length !== before) this.#save();
    return this.#data.accounts.length !== before;
  }

  // ---- Telegram application credentials (set up from the dashboard) ----------------

  /** { apiId, apiHash, savedAt } or null. The hash is stored encrypted with SESSION_SECRET. */
  getApiCredentials() {
    const c = this.#data.apiCredentials;
    if (!c) return null;
    try {
      return { apiId: Number(c.apiId), apiHash: this.#cipher.decrypt(c.hash), savedAt: c.savedAt };
    } catch {
      return null; // wrong SESSION_SECRET: reported separately by apiCredentialsUnreadable()
    }
  }

  apiCredentialsUnreadable() {
    const c = this.#data.apiCredentials;
    if (!c) return false;
    try {
      this.#cipher.decrypt(c.hash);
      return false;
    } catch {
      return true;
    }
  }

  setApiCredentials({ apiId, apiHash }) {
    const id = Number(apiId);
    if (!Number.isInteger(id) || id <= 0) throw new ValidationError('The app ID must be a positive whole number.');
    const hash = String(apiHash ?? '').trim();
    if (!/^[0-9a-f]{32}$/i.test(hash)) throw new ValidationError('The app hash must be 32 hexadecimal characters.');
    this.#data.apiCredentials = { apiId: id, hash: this.#cipher.encrypt(hash), savedAt: Date.now() };
    this.#save();
    return { apiId: id, savedAt: this.#data.apiCredentials.savedAt };
  }

  // ---- anti-ban -----------------------------------------------------------

  getAntiban() {
    return structuredClone(this.#data.settings.antiban);
  }

  /** Partial update; throws ValidationError on bad values. */
  setAntiban(input) {
    this.#data.settings.antiban = normalizeSettings(input ?? {}, this.#data.settings.antiban);
    this.#save();
    return this.getAntiban();
  }

  // ---- Amazon affiliate tags ------------------------------------------------------

  /** { tag, stores: { "amazon.in": "name-21" } }: the main tag, and tags that only apply to one Amazon store. */
  getAmazon() {
    return structuredClone(this.#data.settings.amazon);
  }

  /** Partial update; throws ValidationError on bad values. */
  setAmazon(input) {
    this.#data.settings.amazon = normalizeAmazonSettings(input ?? {}, this.#data.settings.amazon);
    this.#save();
    return this.getAmazon();
  }

  // ---- external access (relay tunnel) -------------------------------------------------

  getTunnel() {
    return structuredClone(this.#data.settings.tunnel);
  }

  /** Partial update; throws ValidationError on bad values. */
  setTunnel(input) {
    this.#data.settings.tunnel = normalizeTunnelSettings(input ?? {}, this.#data.settings.tunnel);
    this.#save();
    return this.getTunnel();
  }

  // ---- tailnet (serve the dashboard on this device's own Tailscale address) ---------

  getNetwork() {
    return structuredClone(this.#data.settings.network);
  }

  /** Partial update; throws ValidationError on bad values. */
  setNetwork(input) {
    this.#data.settings.network = normalizeNetworkSettings(input ?? {}, this.#data.settings.network);
    this.#save();
    return this.getNetwork();
  }

  // ---- Amazon web session (short links) ---------------------------------------

  /** The Amazon login state (cookies and connection), or null. Encrypted at rest: a cookie is a bearer token. */
  getAmznSession() {
    const raw = this.#data.amznSession;
    if (!raw || raw.encrypted !== true || typeof raw.data !== 'string') return null;
    try {
      const parsed = JSON.parse(this.#cipher.decrypt(raw.data));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  setAmznSession(state) {
    this.#data.amznSession = state ? { encrypted: true, data: this.#cipher.encrypt(JSON.stringify(state)) } : null;
    this.#save();
  }

  // ---- Facebook accounts (posting to personal profiles) -------------------------

  /** Decrypt one stored account blob; null when it cannot be read. Encrypted at rest: a cookie is a bearer token. */
  #fbState(raw) {
    if (!raw || raw.encrypted !== true || typeof raw.data !== 'string') return null;
    try {
      const parsed = JSON.parse(this.#cipher.decrypt(raw.data));
      return parsed && typeof parsed === 'object' ? parsed : null;
    } catch {
      return null;
    }
  }

  /** Every connected Facebook account as { id, state }, or [] when none is. */
  getFacebookAccounts() {
    return this.#data.facebookAccounts.map((a) => ({ id: a.id, state: this.#fbState(a) })).filter((a) => a.state);
  }

  getFacebookAccount(id) {
    return this.getFacebookAccounts().find((a) => a.id === id) ?? null;
  }

  /** Store or replace one account's encrypted session state. */
  setFacebookAccount(id, state) {
    const blob = state ? { id, encrypted: true, data: this.#cipher.encrypt(JSON.stringify(state)) } : null;
    const list = this.#data.facebookAccounts.filter((a) => a.id !== id);
    if (blob) list.push(blob);
    this.#data.facebookAccounts = list;
    this.#save();
  }

  removeFacebookAccount(id) {
    const list = this.#data.facebookAccounts.filter((a) => a.id !== id);
    if (list.length === this.#data.facebookAccounts.length) return false;
    this.#data.facebookAccounts = list;
    this.#save();
    return true;
  }

  // ---- Facebook HTTP capture contract --------------------------------------

  /** The captured composer contract cookie-only posting replays, or null when it has never been captured. */
  getFbCapture() {
    return this.#data.fbCapture ? structuredClone(this.#data.fbCapture) : null;
  }

  setFbCapture(capture) {
    this.#data.fbCapture = capture ? structuredClone(capture) : null;
    this.#save();
  }

  // ---- Facebook Graph tokens ------------------------------------------------

  /** The optional Graph tokens an account carries (a user token for profile photos, a Page token for Page posts). */
  getFacebookTokens(id) {
    const t = this.#data.fbTokens?.[id];
    return t ? structuredClone(t) : null;
  }

  setFacebookTokens(id, tokens) {
    this.#data.fbTokens = this.#data.fbTokens && typeof this.#data.fbTokens === 'object' ? this.#data.fbTokens : {};
    const next = tokens && Object.keys(tokens).length ? structuredClone(tokens) : null;
    if (next) this.#data.fbTokens[id] = next;
    else delete this.#data.fbTokens[id];
    this.#save();
    return next;
  }

  getAntibanState(id) {
    const a = this.#data.accounts.find((x) => x.id === id);
    return a?.antibanState ? structuredClone(a.antibanState) : null;
  }

  setAntibanState(id, state) {
    const a = this.#data.accounts.find((x) => x.id === id);
    if (!a) return;
    a.antibanState = state;
    this.#save();
  }

  // ---- rules --------------------------------------------------------------

  listRules(accountId) {
    const all = this.#data.rules;
    return structuredClone(accountId ? all.filter((r) => r.accountId === accountId) : all);
  }

  getRule(id) {
    const r = this.#data.rules.find((x) => x.id === id);
    return r ? structuredClone(r) : null;
  }

  #validate(rule, selfId) {
    if (!this.#data.accounts.some((a) => a.id === rule.accountId)) throw new ValidationError('Unknown account.');
    if (rule.destAccountId && !this.#data.accounts.some((a) => a.id === rule.destAccountId)) throw new ValidationError('Unknown account to post with.');
    // a route may only name a Facebook account that is actually connected (the Social page)
    if (rule.facebookAccount && !this.getFacebookAccount(rule.facebookAccount)) throw new ValidationError('That Facebook account is not connected — pick another one on the Social tab.');
    const others = this.#data.rules.filter((r) => r.id !== selfId);
    const conflict = findLoopConflict({ ...rule, id: selfId }, others);
    if (conflict) throw new ValidationError(conflict);
  }

  addRule(input) {
    const rule = normalizeRule(input);
    this.#validate(rule, null);
    const stored = { id: crypto.randomUUID(), createdAt: Date.now(), ...rule };
    this.#data.rules.push(stored);
    this.#save();
    return structuredClone(stored);
  }

  updateRule(id, patch) {
    const idx = this.#data.rules.findIndex((r) => r.id === id);
    if (idx === -1) return null;
    const current = this.#data.rules[idx];
    const merged = normalizeRule({ ...current, ...patch, filters: { ...current.filters, ...(patch.filters ?? {}) } });
    this.#validate(merged, id);
    this.#data.rules[idx] = { id, createdAt: current.createdAt, ...merged };
    this.#save();
    return structuredClone(this.#data.rules[idx]);
  }

  removeRule(id) {
    const before = this.#data.rules.length;
    this.#data.rules = this.#data.rules.filter((r) => r.id !== id);
    if (this.#data.rules.length !== before) this.#save();
    return this.#data.rules.length !== before;
  }
}

/**
 * The relay the app dials out to so its dashboard can be reached from outside the device: a host+port on a
 * machine running android/scripts/relay.py, plus the token that authenticates this side of the tunnel.
 * Off by default — nothing about the app changes until someone turns it on in the dashboard.
 */
function defaultTunnelSettings() {
  return { enabled: false, host: '', port: 2222, token: '' };
}

/** `tailnet: true` also serves the dashboard on the device's own 100.x address, when it has one. */
function defaultNetworkSettings() {
  return { tailnet: false };
}

function normalizeNetworkSettings(input, prev) {
  const out = { ...defaultNetworkSettings(), ...prev };
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  if (src.tailnet !== undefined) {
    if (typeof src.tailnet !== 'boolean') throw new ValidationError('The tailnet switch must be true or false.');
    out.tailnet = src.tailnet;
  }
  return out;
}

/** Partial update merged over `prev`; throws ValidationError on bad values. */
function normalizeTunnelSettings(input, prev) {
  const out = { ...defaultTunnelSettings(), ...prev };
  const src = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  if (src.enabled !== undefined) {
    if (typeof src.enabled !== 'boolean') throw new ValidationError('The relay switch must be true or false.');
    out.enabled = src.enabled;
  }
  if (src.host !== undefined) {
    const host = String(src.host ?? '').trim().replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    if (host && /[\s/:]/.test(host)) throw new ValidationError('The relay host must be a bare name or IP — the port goes in its own field.');
    out.host = host;
  }
  if (src.port !== undefined) {
    const port = Number(src.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ValidationError('The relay port must be a whole number from 1 to 65535.');
    out.port = port;
  }
  if (src.token !== undefined) {
    const token = String(src.token ?? '').trim();
    if (token.length > 128) throw new ValidationError('The relay token can be at most 128 characters.');
    out.token = token;
  }
  return out;
}
