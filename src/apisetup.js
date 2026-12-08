/**
 * One-time Telegram application setup from the dashboard ("no pasting").
 *
 * Telegram requires every app to have an api_id/api_hash issued to its owner; there is no way around that.
 * Instead of asking the operator to copy them from my.telegram.org, this signs in there with the operator's phone
 * number (they type the code Telegram sends them), registers an app named "Telegram Auto-Forward" for them and keeps
 * the result — hash encrypted — in the data store. Official apps' public credentials are deliberately NOT used.
 *
 * Only ever offered when no credentials come from the environment, and (to avoid orphaning sessions) never replaced
 * while accounts are connected.
 */
import crypto from 'node:crypto';
import { normalizePhone } from './accounts.js';
import { apiConfigured } from './config.js';
import { DevPortal, PortalError, describeDiag } from './devportal.js';
import { HttpError } from './errors.js';
import { ValidationError } from './rules.js';

/**
 * The login code Telegram sends is a short string of letters and digits inside a message
 * ("Web login code. … This is your login code: AbCd1234… Do not give this code to anyone…").
 * Accept the bare code, or the whole message pasted in.
 */
export function extractLoginCode(raw) {
  const t = String(raw ?? '').trim();
  if (/^[\w-]{4,32}$/.test(t)) return t;
  return /login code:\s*([A-Za-z0-9_-]{4,32})(?![\w-])/i.exec(t.replace(/\s+/g, ' '))?.[1] ?? null;
}

const FRIENDLY = {
  'rate-limit': 'Telegram asked for a pause (too many attempts). Wait a while and try again, or enter the values manually.',
  'bad-phone': 'Telegram did not accept that phone number. Use international format, e.g. +14155550123.',
  'bad-code': 'That login code is wrong. Copy it exactly as Telegram sent it (pasting the whole message works too) and try again.',
  blocked: 'my.telegram.org blocked the request (it sometimes does for servers or VPNs). Try again later, or enter the values manually.',
  network: "This server couldn't reach my.telegram.org. Check its internet connection.",
  refused: 'my.telegram.org refused to register the app. Try again later, or enter the values manually.',
  unexpected: "my.telegram.org answered in a way this app doesn't understand (the site may have changed). Enter the values manually instead.",
};

const FINAL = new Set(['success', 'error', 'expired', 'cancelled']);

export class ApiSetup {
  #attempts = new Map();
  #starts = [];

  constructor({ config, store, portalFactory = () => new DevPortal(), log = console, ttlMs = 10 * 60_000, maxStartsPerHour = 5, maxCodeTries = 3, now = Date.now }) {
    this.config = config;
    this.store = store;
    this.portalFactory = portalFactory;
    this.log = log;
    this.ttlMs = ttlMs;
    this.maxStartsPerHour = maxStartsPerHour;
    this.maxCodeTries = maxCodeTries;
    this.now = now;
  }

  status() {
    return { configured: apiConfigured(this.config), source: this.config.apiSource ?? null };
  }

  #assertEligible() {
    if (this.config.apiSource === 'env') {
      throw new HttpError(409, 'The Telegram app credentials come from the server environment (.env). Remove TELEGRAM_API_ID / TELEGRAM_API_HASH there to use the dashboard setup instead.');
    }
    if (apiConfigured(this.config) && this.store.listAccounts().length > 0) {
      throw new HttpError(409, 'Accounts are already connected with the current credentials. Remove them first if you really want to replace the credentials.');
    }
  }

  #apply({ apiId, apiHash }) {
    this.store.setApiCredentials({ apiId, apiHash });
    this.config.apiId = apiId;
    this.config.apiHash = apiHash;
    this.config.apiSource = 'saved';
  }

  /** Fallback for when the automatic way fails: type the two values in. */
  setManual({ apiId, apiHash }) {
    this.#assertEligible();
    const id = String(apiId ?? '').trim();
    if (!/^\d+$/.test(id)) throw new ValidationError('The app ID must be a positive whole number.');
    this.#apply({ apiId: Number(id), apiHash: String(apiHash ?? '').trim().toLowerCase() });
    return this.status();
  }

  begin(rawPhone) {
    this.#assertEligible();
    const phone = normalizePhone(rawPhone);
    const t = this.now();
    this.#starts = this.#starts.filter((x) => t - x < 3_600_000);
    if (this.#starts.length >= this.maxStartsPerHour) {
      throw new HttpError(429, 'Too many setup attempts in the last hour. Wait a while, or enter the values manually.');
    }
    this.#starts.push(t);
    for (const a of this.#attempts.values()) if (!FINAL.has(a.status)) this.#end(a, 'cancelled'); // one at a time

    const att = { id: crypto.randomUUID(), status: 'sending', phone, error: null, detail: null, created: null, codeTries: 0, portal: this.portalFactory(), timer: null };
    att.timer = setTimeout(() => {
      if (!FINAL.has(att.status)) {
        att.error = 'This setup expired. Start again.';
        this.#end(att, 'expired');
      }
    }, this.ttlMs);
    att.timer.unref?.();
    this.#attempts.set(att.id, att);

    att.portal
      .sendCode(phone)
      .then(() => {
        if (att.status === 'sending') att.status = 'awaiting_code';
      })
      .catch((e) => this.#fail(att, e));
    return this.#view(att);
  }

  getAttempt(id) {
    return this.#view(this.#get(id));
  }

  submitCode(id, raw) {
    const att = this.#get(id);
    if (att.status !== 'awaiting_code') throw new HttpError(409, 'Not waiting for the login code right now.');
    const code = extractLoginCode(raw);
    if (!code) throw new ValidationError('Enter the login code exactly as Telegram sent it (letters and digits) — or paste the whole message.');
    att.status = 'working';
    att.error = null;

    const portal = att.portal; // our own reference: a cancel/expiry meanwhile clears att.portal
    (async () => {
      try {
        await portal.verify(code);
        const creds = await portal.credentials({
          title: 'Telegram Auto-Forward',
          shortName: `tgautofwd${crypto.randomBytes(5).toString('hex')}`,
          description: 'Self-hosted Telegram auto-forward',
        });
        if (att.status !== 'working') return; // cancelled / expired meanwhile
        this.#apply(creds);
        att.created = creds.created;
        this.#end(att, 'success');
        this.log.info?.('Telegram app credentials set up from the dashboard', { apiId: creds.apiId, created: creds.created });
      } catch (e) {
        if (e instanceof PortalError && e.kind === 'bad-code' && ++att.codeTries < this.maxCodeTries) {
          att.status = 'awaiting_code';
          att.error = FRIENDLY['bad-code'];
          att.detail = describeDiag(e.diag);
        } else this.#fail(att, e);
      }
    })();
    return this.#view(att);
  }

  cancel(id) {
    const att = this.#attempts.get(id);
    if (!att) return;
    if (!FINAL.has(att.status)) this.#end(att, 'cancelled');
    this.#attempts.delete(id);
  }

  // ---- internals --------------------------------------------------------------

  #get(id) {
    const att = this.#attempts.get(id);
    if (!att) throw new HttpError(404, 'Setup attempt not found or expired.');
    return att;
  }

  #end(att, status) {
    clearTimeout(att.timer);
    att.status = status;
    att.portal = null; // drops the cookies / login password held by the portal client
    const t = setTimeout(() => this.#attempts.delete(att.id), 120_000);
    t.unref?.();
  }

  #fail(att, e) {
    if (FINAL.has(att.status)) return;
    const kind = e instanceof PortalError ? e.kind : 'unexpected';
    att.error = FRIENDLY[kind] ?? FRIENDLY.unexpected;
    att.detail = e instanceof PortalError ? describeDiag(e.diag) : null; // what came back, minus secrets: shown in the dashboard
    this.log.warn?.('Telegram app setup failed', { kind, reason: e?.message, ...(e instanceof PortalError && e.diag ? { diag: e.diag } : {}) });
    this.#end(att, 'error');
  }

  #view(att) {
    return { id: att.id, status: att.status, error: att.error, detail: att.detail, phone: att.phone, created: att.created };
  }
}
