/**
 * Anti-ban layer: everything that keeps an account's sending behaviour calm and reacts when
 * Telegram pushes back.
 *
 * Telegram does NOT publish limits for user accounts (the only documented figure is "≈1 message/s
 * per chat and ≈20 messages/min per group"). The numbers below are conservative heuristics, not
 * guarantees. The reactive part (flood waits, PEER_FLOOD, slow mode, chats that reject us) follows
 * what Telegram actually tells us and cannot be switched off.
 *
 *  proactive (can be disabled with `enabled: false`):
 *    - random human-like delay between sends, per-minute / per-hour / per-day caps per account
 *    - per-destination per-minute cap
 *    - warm-up: a fresh session starts with a low daily cap that doubles every day
 *    - quiet hours: hold sends during a daily window
 *  reactive (always on):
 *    - FloodWait / PEER_FLOOD → account-wide cooldown, escalating on repeats, plus a temporary slow-down
 *    - SlowMode → wait for that chat only
 *    - chats that keep rejecting us are muted for a while instead of being hammered
 */
import { errors } from 'telegram';
import { ValidationError } from './rules.js';

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// ---------------------------------------------------------------------------
// settings
// ---------------------------------------------------------------------------

export const PRESETS = {
  safe: { minDelayMs: 2000, maxDelayMs: 6000, perMinute: 10, perHour: 200, perDay: 1000, perDestPerMinute: 6, warmup: true, warmupStartPerDay: 50, maxQueue: 200, maxQueueAgeMin: 30 },
  balanced: { minDelayMs: 1500, maxDelayMs: 4000, perMinute: 15, perHour: 400, perDay: 2000, perDestPerMinute: 10, warmup: true, warmupStartPerDay: 100, maxQueue: 300, maxQueueAgeMin: 30 },
  fast: { minDelayMs: 500, maxDelayMs: 1500, perMinute: 25, perHour: 800, perDay: 5000, perDestPerMinute: 18, warmup: false, warmupStartPerDay: 100, maxQueue: 500, maxQueueAgeMin: 20 },
};

export function localTimeZone() {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch {
    return 'UTC';
  }
}

export function defaultSettings() {
  return {
    enabled: true,
    preset: 'safe',
    ...PRESETS.safe,
    quietHours: { enabled: false, start: '00:00', end: '07:00', timezone: localTimeZone() },
  };
}

const RANGES = {
  minDelayMs: [0, 60_000],
  maxDelayMs: [0, 120_000],
  perMinute: [1, 120],
  perHour: [1, 5000],
  perDay: [1, 50_000],
  perDestPerMinute: [1, 60],
  warmupStartPerDay: [10, 5000],
  maxQueue: [10, 5000],
  maxQueueAgeMin: [1, 1440],
};
const LABELS = {
  minDelayMs: 'Minimum delay',
  maxDelayMs: 'Maximum delay',
  perMinute: 'Messages per minute',
  perHour: 'Messages per hour',
  perDay: 'Messages per day',
  perDestPerMinute: 'Messages per minute to one chat',
  warmupStartPerDay: 'Warm-up starting cap',
  maxQueue: 'Queue size',
  maxQueueAgeMin: 'Max queue age (minutes)',
};

const HM = /^([01]\d|2[0-3]):([0-5]\d)$/;

function validTimeZone(tz) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

function presetOf(s) {
  for (const [name, p] of Object.entries(PRESETS)) {
    if (Object.keys(p).every((k) => s[k] === p[k])) return name;
  }
  return 'custom';
}

/**
 * Validate user input into a complete settings object. Fields that are missing fall back to `base`;
 * a `preset` name (safe|balanced|fast) first loads that preset's numbers, then explicit fields win.
 */
export function normalizeSettings(input = {}, base = defaultSettings()) {
  const merged = { ...base };
  if (input.preset && input.preset !== 'custom') {
    if (!PRESETS[input.preset]) throw new ValidationError('Unknown preset.');
    Object.assign(merged, PRESETS[input.preset]);
  }
  for (const k of Object.keys(RANGES)) {
    if (input[k] !== undefined) merged[k] = input[k];
  }
  if (input.warmup !== undefined) merged.warmup = input.warmup;
  if (input.enabled !== undefined) merged.enabled = input.enabled;

  for (const [k, [lo, hi]] of Object.entries(RANGES)) {
    const n = Number(merged[k]);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n < lo || n > hi) {
      throw new ValidationError(`${LABELS[k]} must be a whole number between ${lo} and ${hi}.`);
    }
    merged[k] = n;
  }
  if (merged.maxDelayMs < merged.minDelayMs) throw new ValidationError('Maximum delay can\'t be smaller than the minimum delay.');
  merged.enabled = Boolean(merged.enabled);
  merged.warmup = Boolean(merged.warmup);

  const q = { ...base.quietHours, ...(input.quietHours ?? {}) };
  q.enabled = Boolean(q.enabled);
  if (!HM.test(q.start) || !HM.test(q.end)) throw new ValidationError('Quiet hours must be HH:MM (24-hour).');
  if (!validTimeZone(q.timezone)) throw new ValidationError('Unknown time zone (use e.g. Europe/Berlin or UTC).');
  if (q.enabled && q.start === q.end) throw new ValidationError('Quiet hours start and end can\'t be the same.');
  merged.quietHours = { enabled: q.enabled, start: q.start, end: q.end, timezone: q.timezone };

  merged.preset = presetOf(merged);
  return merged;
}

// ---------------------------------------------------------------------------
// error classification
// ---------------------------------------------------------------------------

const DEST_REJECTS = new Set([
  'CHAT_WRITE_FORBIDDEN',
  'CHAT_ADMIN_REQUIRED',
  'USER_BANNED_IN_CHANNEL',
  'CHANNEL_PRIVATE',
  'CHANNEL_INVALID',
  'PEER_ID_INVALID',
  'USER_IS_BLOCKED',
  'CHAT_SEND_PLAIN_FORBIDDEN',
  'CHAT_RESTRICTED',
]);
const DEAD_SESSION = new Set(['AUTH_KEY_UNREGISTERED', 'SESSION_REVOKED', 'SESSION_EXPIRED', 'USER_DEACTIVATED', 'USER_DEACTIVATED_BAN', 'AUTH_KEY_DUPLICATED']);

/** Map a GramJS/network error onto what the governor should do about it. */
export function classifySendError(err) {
  const code = err?.errorMessage;
  if (err instanceof errors.SlowModeWaitError) return { kind: 'slowmode', seconds: err.seconds };
  if (err instanceof errors.FloodError || code === 'FLOOD') return { kind: 'flood', seconds: Number(err.seconds) || 30 };
  if (code === 'PEER_FLOOD') return { kind: 'peerflood' };
  if (DEAD_SESSION.has(code)) return { kind: 'dead' };
  if (code === 'CHAT_FORWARDS_RESTRICTED') return { kind: 'pair' };
  if (DEST_REJECTS.has(code)) return { kind: 'dest' };
  if (err instanceof errors.ServerError || err instanceof errors.TimedOutError || /timeout|not connected|disconnected|ECONN|ETIMEDOUT|socket/i.test(err?.message ?? '')) {
    return { kind: 'transient' };
  }
  return { kind: 'other' };
}

// ---------------------------------------------------------------------------
// quiet hours
// ---------------------------------------------------------------------------

const formatters = new Map();
function minutesOfDay(ms, timeZone) {
  let f = formatters.get(timeZone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    formatters.set(timeZone, f);
  }
  const parts = f.formatToParts(new Date(ms));
  const h = Number(parts.find((p) => p.type === 'hour').value);
  const m = Number(parts.find((p) => p.type === 'minute').value);
  return h * 60 + m;
}
const toMinutes = (hm) => Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3));

/** Milliseconds until quiet hours end (0 when not in a quiet window). */
export function quietRemainingMs(ms, quiet) {
  if (!quiet?.enabled) return 0;
  const cur = minutesOfDay(ms, quiet.timezone);
  const s = toMinutes(quiet.start);
  const e = toMinutes(quiet.end);
  const inside = s < e ? cur >= s && cur < e : cur >= s || cur < e;
  if (!inside) return 0;
  // `cur` ignores seconds; every real time zone is a whole number of minutes from UTC, so `ms % MIN` is the seconds already elapsed.
  return ((e - cur + 1440) % 1440) * MIN - (ms % MIN) + SEC;
}

// ---------------------------------------------------------------------------
// Governor
// ---------------------------------------------------------------------------

const BREAKER_STRIKES = 3; // consecutive rejections before a chat is muted

/**
 * Decides when an account may send next. Pure bookkeeping: no I/O, clock and RNG are injectable.
 * One Governor per account; its persistent part (cooldown, strikes, 24h usage) survives restarts.
 */
export class Governor {
  #getSettings;
  #now;
  #random;
  #onChange;
  #sessionStartedAt;
  #s; // persistent state
  #recent = []; // [{ t, n }] sends in the last minute
  #destRecent = new Map(); // destId -> [{ t, n }]
  #nextSendAt = 0;
  #blocked = new Map(); // key -> until
  #failures = new Map(); // key -> { n, mutes }

  constructor({ getSettings, sessionStartedAt, state, now = Date.now, random = Math.random, onChange = () => {} }) {
    this.#getSettings = getSettings;
    this.#now = now;
    this.#random = random;
    this.#onChange = onChange;
    this.#sessionStartedAt = sessionStartedAt ?? now();
    this.#s = {
      cooldownUntil: Number(state?.cooldownUntil) || 0,
      cooldownReason: state?.cooldownReason ?? null,
      strikes: Array.isArray(state?.strikes) ? state.strikes.filter((x) => x && Number.isFinite(x.t)) : [],
      buckets: { ...(state?.buckets ?? {}) },
    };
  }

  /** Plain object suitable for persisting. */
  exportState() {
    this.#prune(this.#now());
    return structuredClone(this.#s);
  }

  setSessionStart(ts) {
    this.#sessionStartedAt = ts;
  }

  /** Milliseconds of quiet hours left right now (0 if none, or if proactive pacing is off). */
  quietRemaining() {
    const s = this.#getSettings();
    return s.enabled ? quietRemainingMs(this.#now(), s.quietHours) : 0;
  }

  // ---- derived values -------------------------------------------------------

  #prune(now) {
    this.#s.strikes = this.#s.strikes.filter((x) => now - x.t < DAY);
    const nowM = Math.floor(now / MIN);
    for (const k of Object.keys(this.#s.buckets)) if (Number(k) <= nowM - 1440) delete this.#s.buckets[k];
    this.#recent = this.#recent.filter((x) => now - x.t < MIN);
    for (const [d, list] of this.#destRecent) {
      const kept = list.filter((x) => now - x.t < MIN);
      if (kept.length) this.#destRecent.set(d, kept);
      else this.#destRecent.delete(d);
    }
    for (const [k, until] of this.#blocked) if (until <= now) this.#blocked.delete(k);
  }

  /** After a flood, all pacing is multiplied (×2 per strike in the last 6h, max ×8). */
  slowFactor(now = this.#now()) {
    const n = this.#s.strikes.filter((x) => now - x.t < 6 * HOUR).length;
    return n === 0 ? 1 : Math.min(8, 2 ** n);
  }

  #warmupCap(s, now) {
    if (!s.warmup) return Infinity;
    const days = Math.max(0, Math.floor((now - this.#sessionStartedAt) / DAY));
    return Math.min(s.warmupStartPerDay * 2 ** Math.min(days, 20), Number.MAX_SAFE_INTEGER);
  }

  #effective(now) {
    const s = this.#getSettings();
    const slow = this.slowFactor(now);
    return {
      s,
      slow,
      minDelay: s.minDelayMs * slow,
      maxDelay: s.maxDelayMs * slow,
      perMinute: Math.max(1, Math.floor(s.perMinute / slow)),
      perHour: Math.max(1, Math.floor(s.perHour / slow)),
      dayCap: Math.min(s.perDay, this.#warmupCap(s, now)),
    };
  }

  #bucketUsed(now, windowMin) {
    const nowM = Math.floor(now / MIN);
    let used = 0;
    for (const [k, n] of Object.entries(this.#s.buckets)) if (Number(k) > nowM - windowMin) used += n;
    return used;
  }

  /** Wait until enough of the oldest buckets leave the window for `count` more messages to fit. */
  #bucketWait(now, windowMin, cap, count) {
    const nowM = Math.floor(now / MIN);
    const keys = Object.keys(this.#s.buckets).map(Number).filter((k) => k > nowM - windowMin).sort((a, b) => a - b);
    let used = keys.reduce((a, k) => a + this.#s.buckets[k], 0);
    for (const k of keys) {
      used -= this.#s.buckets[k];
      if (used + count <= cap || used === 0) return Math.max(SEC, (k + windowMin) * MIN - now);
    }
    return SEC;
  }

  #sum(list) {
    return list.reduce((a, x) => a + x.n, 0);
  }

  // ---- gate -------------------------------------------------------------------

  /**
   * May we send `count` messages to `destId` right now?
   * → { waitMs: 0 } or { waitMs, scope: 'account' | 'dest', reason }.
   * 'account' blocks every send; 'dest' only blocks that chat (others may proceed).
   */
  check(destId, count = 1, pairKey = null) {
    const now = this.#now();
    this.#prune(now);
    const e = this.#effective(now);

    if (this.#s.cooldownUntil > now) {
      return { waitMs: this.#s.cooldownUntil - now, scope: 'account', reason: this.#s.cooldownReason || 'cooling down' };
    }

    if (e.s.enabled) {
      const q = quietRemainingMs(now, e.s.quietHours);
      if (q > 0) return { waitMs: q, scope: 'account', reason: `quiet hours (until ${e.s.quietHours.end} ${e.s.quietHours.timezone})` };

      const day = this.#bucketUsed(now, 1440);
      if (day + count > e.dayCap && day > 0) {
        const warm = e.dayCap < e.s.perDay;
        return { waitMs: this.#bucketWait(now, 1440, e.dayCap, count), scope: 'account', reason: `${warm ? 'warm-up ' : ''}daily limit (${e.dayCap}) reached` };
      }
      const hour = this.#bucketUsed(now, 60);
      if (hour + count > e.perHour && hour > 0) {
        return { waitMs: this.#bucketWait(now, 60, e.perHour, count), scope: 'account', reason: `hourly limit (${e.perHour}) reached` };
      }
      const minute = this.#sum(this.#recent);
      if (minute + count > e.perMinute && minute > 0) {
        let need = minute + count - e.perMinute;
        let wait = MIN;
        for (const r of this.#recent) {
          need -= r.n;
          if (need <= 0) {
            wait = r.t + MIN - now;
            break;
          }
        }
        return { waitMs: Math.max(50, wait), scope: 'account', reason: `per-minute limit (${e.perMinute}) reached` };
      }
      if (this.#nextSendAt > now) return { waitMs: this.#nextSendAt - now, scope: 'account', reason: 'spacing sends like a human' };
    }

    for (const key of [`dest:${destId}`, pairKey && `pair:${pairKey}`]) {
      const until = key && this.#blocked.get(key);
      if (until && until > now) return { waitMs: until - now, scope: 'dest', reason: 'this chat is paused (slow mode or repeated rejections)' };
    }

    if (e.s.enabled) {
      const list = this.#destRecent.get(destId) ?? [];
      const used = this.#sum(list);
      const cap = e.s.perDestPerMinute;
      if (used + count > cap && used > 0) {
        let need = used + count - cap;
        let wait = MIN;
        for (const r of list) {
          need -= r.n;
          if (need <= 0) {
            wait = r.t + MIN - now;
            break;
          }
        }
        return { waitMs: Math.max(50, wait), scope: 'dest', reason: `per-chat limit (${cap}/min) reached` };
      }
    }
    return { waitMs: 0 };
  }

  /** Call after a successful send. */
  record(destId, count = 1, pairKey = null) {
    const now = this.#now();
    const e = this.#effective(now);
    this.#recent.push({ t: now, n: count });
    const list = this.#destRecent.get(destId) ?? [];
    list.push({ t: now, n: count });
    this.#destRecent.set(destId, list);
    const m = Math.floor(now / MIN);
    this.#s.buckets[m] = (this.#s.buckets[m] ?? 0) + count;
    if (e.s.enabled) this.#nextSendAt = now + e.minDelay + this.#random() * (e.maxDelay - e.minDelay);
    this.noteDestOk(destId, pairKey);
    this.#onChange('usage');
  }

  // ---- reactions ------------------------------------------------------------------

  #cooldown(ms, reason) {
    const now = this.#now();
    const until = now + ms;
    if (until > this.#s.cooldownUntil) {
      this.#s.cooldownUntil = until;
      this.#s.cooldownReason = reason;
    }
    this.#onChange('critical'); // persist right away: a restart must not forget a cooldown
    return { cooldownMs: this.#s.cooldownUntil - now, reason: this.#s.cooldownReason };
  }

  /** Telegram told us to wait `seconds`. We wait a bit longer, and longer still on repeats. */
  noteFlood(seconds) {
    const now = this.#now();
    this.#s.strikes.push({ t: now, kind: 'flood' });
    const recent = this.#s.strikes.filter((x) => x.kind === 'flood' && now - x.t < DAY).length;
    const base = seconds * SEC * 1.2 + 5 * SEC + this.#random() * 10 * SEC;
    const wait = Math.min(6 * HOUR, base * 2 ** (recent - 1));
    return this.#cooldown(wait, `Telegram flood wait (${seconds}s asked)`);
  }

  /** PEER_FLOOD: Telegram considers the account too spammy. 1h, doubling per repeat, max 24h. */
  notePeerFlood() {
    const now = this.#now();
    this.#s.strikes.push({ t: now, kind: 'peer' });
    const recent = this.#s.strikes.filter((x) => x.kind === 'peer' && now - x.t < DAY).length;
    const wait = Math.min(DAY, HOUR * 2 ** (recent - 1));
    return this.#cooldown(wait, 'Telegram limited this account (PEER_FLOOD)');
  }

  /** Slow mode is a per-chat rule, not a strike. */
  noteSlowMode(destId, seconds) {
    this.#blocked.set(`dest:${destId}`, this.#now() + seconds * SEC + 500 + this.#random() * SEC);
  }

  /** A chat rejected us (no permission, banned, restricted…). Mute it after repeated rejections. */
  noteRejection(kind, key) {
    const k = `${kind}:${key}`;
    const f = this.#failures.get(k) ?? { n: 0, mutes: 0 };
    f.n += 1;
    let muted = null;
    if (f.n >= BREAKER_STRIKES) {
      f.mutes += 1;
      f.n = 0;
      const ms = Math.min(DAY, HOUR * 2 ** (f.mutes - 1));
      this.#blocked.set(k, this.#now() + ms);
      muted = { untilMs: ms };
    }
    this.#failures.set(k, f);
    return muted;
  }

  noteDestOk(destId, pairKey = null) {
    this.#failures.delete(`dest:${destId}`);
    if (pairKey) this.#failures.delete(`pair:${pairKey}`);
  }

  // ---- reporting --------------------------------------------------------------------

  snapshot() {
    const now = this.#now();
    this.#prune(now);
    const e = this.#effective(now);
    const warmDays = Math.max(0, Math.floor((now - this.#sessionStartedAt) / DAY));
    const warming = e.s.enabled && e.s.warmup && e.dayCap < e.s.perDay;
    const quiet = e.s.enabled ? quietRemainingMs(now, e.s.quietHours) : 0;
    return {
      proactive: e.s.enabled,
      sentMinute: this.#sum(this.#recent),
      sentHour: this.#bucketUsed(now, 60),
      sentDay: this.#bucketUsed(now, 1440),
      perMinute: e.perMinute,
      perHour: e.perHour,
      dayCap: e.dayCap,
      warmup: warming ? { day: warmDays + 1, cap: e.dayCap, target: e.s.perDay } : null,
      slowFactor: e.slow,
      cooldownUntil: this.#s.cooldownUntil > now ? this.#s.cooldownUntil : 0,
      cooldownReason: this.#s.cooldownUntil > now ? this.#s.cooldownReason : null,
      quietUntil: quiet > 0 ? now + quiet : 0,
      mutedChats: [...this.#blocked].filter(([k, u]) => u > now && k.startsWith('dest:')).map(([k, u]) => ({ id: k.slice(5), until: u })),
    };
  }
}
