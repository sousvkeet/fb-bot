import { CustomFile } from 'telegram/client/uploads.js';
import { NewMessage } from 'telegram/events/index.js';
import { convertMessage, resolveShortLink } from './amazon.js';
import { classifySendError } from './antiban.js';
import { matchesFilters, senderOf } from './rules.js';
import { loadQueue, saveQueue } from './db.js';

// What a saved queue item keeps: everything the send needs, minus `owner` — a live Forwarder, not JSON. A relayed
// item (owner = the account that read the message) is not saved at all: resuming one would need that live object.
const QUEUE_FIELDS = ['chatId', 'msgs', 'ruleId', 'ruleName', 'destId', 'destTitle', 'srcTitle', 'preview', 'mode', 'convertAmazon', 'linkStyle', 'facebookAccount', 'postedBy', 'enqueuedAt', 'deadline', 'attempts', 'notBefore'];

const FRIENDLY_ERRORS = {
  CHAT_FORWARDS_RESTRICTED: 'Source chat has "restrict saving content" enabled, so its messages can\'t be forwarded.',
  CHAT_WRITE_FORBIDDEN: 'This account is not allowed to post in the destination chat.',
  CHAT_ADMIN_REQUIRED: 'This account needs admin rights to post in the destination chat.',
  USER_BANNED_IN_CHANNEL: 'This account is banned in the destination chat.',
  CHANNEL_PRIVATE: 'The chat is private or this account was removed from it.',
  MESSAGE_ID_INVALID: 'The message no longer exists.',
  PEER_ID_INVALID: 'The destination chat could not be found for this account.',
  PEER_FLOOD: 'Telegram limited this account (PEER_FLOOD).',
};

/** A reason a message can't be copied that is already worded for the dashboard (not a Telegram error code). */
export class CopyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CopyError';
  }
}

export function describeError(err) {
  if (err instanceof CopyError) return err.message;
  const code = err?.errorMessage;
  if (code && FRIENDLY_ERRORS[code]) return FRIENDLY_ERRORS[code];
  if (err?.seconds) return `Telegram rate limit (${err.seconds}s).`;
  return code || err?.message || String(err);
}

/** Wall clock with sleeps that can be interrupted (and replaced by a fake in tests). */
export class RealClock {
  #sleepers = new Set();
  now() {
    return Date.now();
  }
  sleep(ms) {
    return new Promise((resolve) => {
      const entry = { timer: null, done: null };
      entry.done = () => {
        clearTimeout(entry.timer);
        this.#sleepers.delete(entry);
        resolve();
      };
      entry.timer = setTimeout(entry.done, ms);
      this.#sleepers.add(entry);
    });
  }
  wake() {
    for (const e of [...this.#sleepers]) e.done();
  }
}

/** A readable name for the chat a message came from, if Telegram sent it along (it does not for every update). */
function chatTitle(msg) {
  try {
    const c = msg.chat;
    const name = c?.title || [c?.firstName, c?.lastName].filter(Boolean).join(' ') || c?.username;
    return name ? String(name).slice(0, 80) : null;
  } catch {
    return null;
  }
}

const EXTENSIONS = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif', 'video/mp4': '.mp4', 'video/webm': '.webm', 'audio/ogg': '.ogg', 'audio/mpeg': '.mp3', 'application/pdf': '.pdf' };

const THUMB_MAX_EDGE = 320; // Telegram ignores a custom thumbnail that is larger than this…
const THUMB_MAX_BYTES = 200 * 1024; // …or heavier than this

/** The biggest of a video's preview pictures that Telegram will accept as a thumbnail on upload (a small JPEG). */
export function pickThumb(thumbs) {
  const fits = (thumbs ?? []).filter((t) => t?.className === 'PhotoSize' && Math.max(t.w ?? 0, t.h ?? 0) <= THUMB_MAX_EDGE && Number(t.size ?? 0) <= THUMB_MAX_BYTES);
  return fits.sort((a, b) => a.w * a.h - b.w * b.h).at(-1) ?? null;
}

/** A document that is really "a file" (PDF, zip, an image sent uncompressed…), as opposed to something Telegram plays. */
const isPlainFile = (info) => info.kind === 'document' && !info.playable;

/**
 * What a message carries, as far as copying it to another account goes. Photos and documents are re-uploaded;
 * a webpage preview is just text; everything else (polls, locations, contacts, dice, games…) can't be copied.
 */
export function describeMedia(msg) {
  const m = msg.media;
  if (!m || m.className === 'MessageMediaEmpty' || m.className === 'MessageMediaWebPage') return { kind: 'text' };
  if (m.className === 'MessageMediaPhoto') return m.ttlSeconds ? { kind: 'unsupported', label: 'self-destructing photos' } : { kind: 'photo' };
  if (m.className === 'MessageMediaDocument' && m.document?.className === 'Document') {
    if (m.ttlSeconds) return { kind: 'unsupported', label: 'self-destructing media' };
    const doc = m.document;
    const attributes = doc.attributes ?? [];
    const named = attributes.find((a) => a.className === 'DocumentAttributeFilename')?.fileName;
    const voice = attributes.some((a) => a.className === 'DocumentAttributeAudio' && a.voice);
    const round = attributes.some((a) => a.className === 'DocumentAttributeVideo' && a.roundMessage);
    const has = (cls) => attributes.some((a) => a.className === cls);
    // Videos, GIFs, round videos, voice notes and music play inside Telegram. They must NOT be sent "as a file", or the
    // copy turns into a plain attachment with no player and no duration.
    const playable = !has('DocumentAttributeSticker') && (has('DocumentAttributeVideo') || has('DocumentAttributeAudio') || has('DocumentAttributeAnimated'));
    const name = named || `${voice ? 'voice' : 'file'}${EXTENSIONS[doc.mimeType] ?? ''}`;
    return { kind: 'document', size: Number(doc.size ?? 0), name, attributes, voice, round, playable, thumb: playable && has('DocumentAttributeVideo') ? pickThumb(doc.thumbs) : null };
  }
  const label = String(m.className ?? 'this kind of message').replace(/^MessageMedia/, '').replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase();
  return { kind: 'unsupported', label: `${label} messages` };
}

const MIN = 60_000;
const ECHO_WINDOW_MS = 15_000; // how long after posting to a chat its outgoing messages count as our own post
const HEARD_MAX = 40; // distinct chats remembered for the "heard from" list
const MAX_ATTEMPTS = { flood: 3, peerflood: 2, slowmode: 5, transient: 3 };
const UNRESOLVABLE_TTL = 10 * MIN; // don't keep asking Telegram about a chat we can't find
const WARM_MIN_INTERVAL = 60_000; // …and never reload the dialog list more than once a minute

/**
 * Listens to one logged-in account and applies that account's rules to incoming messages.
 *
 * Matching messages become queue items (one per destination chat). A single pump drains the queue,
 * asking the Governor before every send, so bursts are spread out, limits are respected, and floods
 * pause the whole account instead of being hammered.
 *
 * - "forward" keeps the "Forwarded from" header; "copy" uses Telegram's drop_author option.
 * - Albums are buffered briefly and sent together so they stay grouped.
 * - Posts made by this app are remembered and never re-forwarded (loop guard).
 * - The same message goes to the same chat only once, even if several rules match.
 */
export class Forwarder {
  #handler;
  #builder = null;
  #queue = [];
  #queueDb = null;
  #persistWarned = false;
  #pumpPromise = null;
  #stopped = false;
  #albums = new Map();
  #seen = new Set();
  #warming = null;
  #lastWarm = 0;
  #unresolvable = new Map();
  #stats = new Map();
  #posted = new Map(); // destId -> when this account last posted there: its own post comes back as an incoming update
  #download = null; // { key, files }: the last message set fetched for a cross-account copy (several chats, one download)
  #converted = null; // { key, result }: the last message set whose Amazon links were converted (several chats, one conversion)
  #shortLinks = new Map(); // tagged link → Amazon's short link for it: Amazon is asked once per product, not once per message
  #facebookPosted = new Set(); // message set ids already posted to Facebook: one post per message, however many chats a route sends it to
  #events = 0; // messages Telegram delivered to this account (excluding our own posts)
  #last = null; // { at, id, title } of the latest one
  #heard = new Map(); // chatId -> { count, lastAt, title }, bounded, least recently heard first
  #startedAt;

  constructor({ accountId, client, store, activity, governor, getSettings, onFatal, relay, maxCopyBytes = 25 * 1024 * 1024, resolveLink = resolveShortLink, convertTimeoutMs = 10_000, shorten = null, postToFacebook = null, clock = new RealClock(), albumWaitMs = 900, queueDb = null, log = console }) {
    this.accountId = accountId;
    this.client = client;
    this.store = store;
    this.activity = activity;
    this.governor = governor;
    this.getSettings = getSettings;
    this.onFatal = onFatal;
    this.relay = relay; // (postingAccountId, item) => { ok, reason? }: hands a copy to the account that posts it
    this.maxCopyBytes = maxCopyBytes;
    this.resolveLink = resolveLink; // opens Amazon short links (amzn.to…) when a route converts Amazon links
    this.convertTimeoutMs = convertTimeoutMs;
    this.shorten = shorten; // async (tagged link) => Amazon's short link; used by routes set to send short links
    this.postToFacebook = postToFacebook; // async (text, link, options) => { id }: posts to the owner's Facebook profile; options.accountId picks which connected account
    this.clock = clock;
    this.albumWaitMs = albumWaitMs;
    this.#queueDb = queueDb;
    this.log = log;
    this.#startedAt = clock.now();
    this.#handler = (event) =>
      this.handleEvent(event).catch((err) => this.log.error(`[${this.accountId}] handler error:`, describeError(err)));
  }

  attach() {
    this.#stopped = false;
    this.#builder = new NewMessage({});
    this.client.addEventHandler(this.#handler, this.#builder);
    this.#resumeQueue();
  }

  detach() {
    this.#stopped = true;
    if (this.#builder) this.client.removeEventHandler(this.#handler, this.#builder);
    this.#builder = null;
    for (const a of this.#albums.values()) clearTimeout(a.timer);
    this.#albums.clear();
    this.#queue = []; // the saved queue is left alone on purpose: what was waiting resumes when this account runs again
    this.clock.wake();
  }

  /**
   * Put back the forwards that were waiting when the process died. At-least-once, on purpose: an item that was
   * mid-send when the power went out can go out twice, while losing a waiting forward silently was the old
   * behaviour — and a duplicate post is easier to notice and delete than a missed message nobody heard about.
   */
  #resumeQueue() {
    if (!this.#queueDb) return;
    let payloads;
    try {
      payloads = loadQueue(this.#queueDb, this.accountId);
    } catch (err) {
      this.log.warn(`[${this.accountId}] could not read the saved queue:`, describeError(err));
      return;
    }
    if (!payloads.length) return;
    // `resumed: true` marks the items as no longer live Message objects: #send then forwards them by id (see there)
    for (const p of payloads) this.#queue.push({ ...p, owner: this, resumed: true });
    this.log.info(`[${this.accountId}] resumed ${payloads.length} queued forward(s) that were waiting when the process stopped`);
    this.#persistQueue();
    this.#pump();
  }

  /** Save the whole queue as one blob. Only this account's own items: a relayed one belongs to its reader's account. */
  #persistQueue() {
    if (!this.#queueDb) return;
    try {
      const items = this.#queue
        .filter((it) => it.owner === this)
        .map((it) => {
          const out = {};
          for (const k of QUEUE_FIELDS) if (k in it) out[k] = it[k];
          // Only what a forward needs to go out again: the id Telegram forwards by, and the text (for routes that
          // repost text and for Amazon conversion). Live Message objects carry BigInts and client references that
          // SQLite cannot hold — and that a restart is exactly what replaces them. Number(m.id) keeps the record
          // JSON-safe whatever shape GramJS delivered the id in, and a plain number is what the resumed send passes.
          out.msgs = it.msgs.map((m) => ({ id: Number(m.id), message: m.message ?? '' }));
          return out;
        });
      saveQueue(this.#queueDb, this.accountId, items);
    } catch (err) {
      // the queue keeps working in memory; say once that it will not survive a restart
      if (!this.#persistWarned) {
        this.#persistWarned = true;
        this.log.warn(`[${this.accountId}] could not save the queue — waiting forwards will not survive a restart:`, describeError(err));
      }
    }
  }

  getStats(ruleId) {
    return { ...this.#stat(ruleId) };
  }

  snapshot() {
    const now = this.clock.now();
    return { queued: this.#queue.length, oldestMs: this.#queue.length ? now - Math.min(...this.#queue.map((i) => i.enqueuedAt)) : 0 };
  }

  /**
   * What this account has actually been told by Telegram since it started listening. When forwarding "does nothing",
   * this answers the first question: are messages arriving at all, and from which chats (vs. the ones the routes watch)?
   * Messages this app posted itself are not counted. Only ids and titles are kept, never message text.
   */
  listening() {
    const strangers = [...this.#heard]
      .reverse() // the Map is kept in recency order, so this is "most recently heard first" even within one millisecond
      .filter(([id]) => this.#rulesFor(id).length === 0)
      .map(([id, h]) => ({ id, title: h.title, count: h.count, lastAt: h.lastAt }))
      .slice(0, 5);
    return { since: this.#startedAt, events: this.#events, lastAt: this.#last?.at ?? null, lastChat: this.#last ? { id: this.#last.id, title: this.#last.title, routed: this.#rulesFor(this.#last.id).length > 0 } : null, strangers };
  }

  /** When this account last received a message in the chat (ms), or null if it has not since it started listening. */
  lastHeard(chatId) {
    return this.#heard.get(String(chatId))?.lastAt ?? null;
  }

  #hear(chatId, msg, routed, ruleTitle) {
    const now = this.clock.now();
    const title = chatTitle(msg) ?? ruleTitle ?? null; // short updates carry no chat; a route already knows the name
    this.#events += 1;
    const h = this.#heard.get(chatId) ?? { count: 0, lastAt: 0, title: null };
    h.count += 1;
    h.lastAt = now;
    h.title = title ?? h.title; // a later update without the chat attached must not erase a name we already know
    this.#last = { at: now, id: chatId, title: h.title };
    this.#heard.delete(chatId); // re-insert: Map order is "least recently heard first"
    this.#heard.set(chatId, h);
    if (this.#heard.size > HEARD_MAX) this.#heard.delete(this.#heard.keys().next().value);
    if (this.#events === 1) this.log.info?.(`[${this.accountId}] Telegram is delivering messages (first one from chat ${chatId}, ${routed ? 'matches a route' : 'no route watches it'})`);
    else this.log.debug?.(`[${this.accountId}] message in chat ${chatId}: ${routed ? 'matches a route' : 'no route watches this chat'}`);
  }

  /**
   * Make the chats of this account resolvable (GramJS only keeps entities in memory).
   * Loading the dialog list is expensive, so it is limited to once per minute.
   */
  warm() {
    if (this.#warming) return this.#warming;
    const now = this.clock.now();
    if (this.#lastWarm && now - this.#lastWarm < WARM_MIN_INTERVAL) return Promise.resolve();
    this.#lastWarm = now;
    this.#warming = this.client
      .getDialogs({ limit: 500 })
      .catch((err) => {
        const c = classifySendError(err);
        if (c.kind === 'flood') this.governor.noteFlood(c.seconds);
        this.log.warn(`[${this.accountId}] could not load dialogs:`, describeError(err));
      })
      .finally(() => {
        this.#warming = null;
      });
    return this.#warming;
  }

  async handleEvent(event) {
    const msg = event?.message;
    if (!msg || this.#stopped) return;
    const chatId = String(msg.chatId ?? '');
    if (!chatId) return;

    const key = `${chatId}:${msg.id}`;
    if (this.#seen.has(key)) return; // already forwarded by us, or duplicate delivery
    const rules = this.#rulesFor(chatId);
    const routed = rules.length > 0;
    // Telegram can announce our own post before the call that made it returns, so it is not yet in #seen. It is not
    // news either: leave it out of "what Telegram delivered" rather than flag the destination as an unwatched chat.
    const ownEcho = msg.out && this.clock.now() - (this.#posted.get(chatId) ?? -Infinity) < ECHO_WINDOW_MS;
    if (!ownEcho) this.#hear(chatId, msg, routed, rules[0]?.sources.find((s) => s.id === chatId)?.title);
    if (!routed) return;
    this.#remember(key);

    if (msg.groupedId) {
      const albumKey = `${chatId}:${msg.groupedId}`;
      const album = this.#albums.get(albumKey) ?? { chatId, msgs: [], timer: null };
      album.msgs.push(msg);
      clearTimeout(album.timer);
      album.timer = setTimeout(() => this.#flushAlbum(albumKey), this.albumWaitMs);
      this.#albums.set(albumKey, album);
      return;
    }
    this.#plan(chatId, [msg]);
  }

  /** Flush pending albums and wait until the queue is empty (or `timeoutMs` passes). For tests/shutdown. */
  async drain({ timeoutMs = 5000 } = {}) {
    for (const k of [...this.#albums.keys()]) this.#flushAlbum(k);
    const deadline = Date.now() + timeoutMs;
    while ((this.#queue.length || this.#pumpPromise) && Date.now() < deadline) {
      if (!this.#pumpPromise) this.#pump();
      await Promise.race([this.#pumpPromise, new Promise((r) => setTimeout(r, 20))]);
      await new Promise((r) => setTimeout(r, 1)); // always yield to the event loop: never spin on microtasks
    }
  }

  // ---- planning -------------------------------------------------------------

  #rulesFor(chatId) {
    return this.store.listRules(this.accountId).filter((r) => r.enabled && r.sources.some((s) => s.id === chatId));
  }

  #remember(key) {
    this.#seen.add(key);
    if (this.#seen.size > 5000) this.#seen.delete(this.#seen.values().next().value);
  }

  /** Counters live with the account that owns the rule, even when another account does the posting. */
  #statFor(item) {
    return (item.owner ?? this).#stat(item.ruleId);
  }

  #stat(ruleId) {
    let s = this.#stats.get(ruleId);
    if (!s) {
      s = { forwarded: 0, failed: 0, lastAt: null };
      this.#stats.set(ruleId, s);
    }
    return s;
  }

  #flushAlbum(albumKey) {
    const album = this.#albums.get(albumKey);
    if (!album) return;
    clearTimeout(album.timer);
    this.#albums.delete(albumKey);
    this.#plan(album.chatId, album.msgs.sort((a, b) => a.id - b.id));
  }

  static describe(msgs) {
    const text = msgs.map((m) => m.message || '').filter(Boolean).join('\n');
    const hasMedia = msgs.some((m) => m.media && m.media.className !== 'MessageMediaWebPage');
    return { text, hasMedia };
  }

  #note(item, kind, extra = {}) {
    const owner = item.owner ?? this;
    owner.activity?.push({
      accountId: owner.accountId,
      postedBy: item.postedBy && item.postedBy !== owner.accountId ? item.postedBy : undefined,
      ruleId: item.ruleId,
      ruleName: item.ruleName,
      source: item.srcTitle,
      destination: item.destTitle,
      mode: item.mode,
      count: item.msgs.length,
      preview: item.preview,
      kind, // sent | held | dropped | failed
      ok: kind === 'sent',
      ...extra,
    });
  }

  #plan(chatId, msgs) {
    const info = Forwarder.describe(msgs);
    const rules = this.#rulesFor(chatId).filter((r) => matchesFilters(r.filters, info));
    if (rules.length === 0) return;
    const preview = info.text.replace(/\s+/g, ' ').slice(0, 80) || (info.hasMedia ? '[media]' : '');
    const settings = this.getSettings();
    const now = this.clock.now();
    // Messages that arrive during quiet hours are meant to wait, so they get that time as extra grace.
    const deadline = now + settings.maxQueueAgeMin * MIN + this.governor.quietRemaining();

    const queued = new Set();
    for (const rule of rules) {
      const src = rule.sources.find((s) => s.id === chatId);
      const poster = senderOf(rule);
      for (const dest of rule.destinations) {
        if (queued.has(`${poster}:${dest.id}`)) continue; // several rules, one chat: send once
        queued.add(`${poster}:${dest.id}`);
        const item = {
          ruleId: rule.id,
          ruleName: rule.name,
          destId: dest.id,
          destTitle: dest.title,
          srcTitle: src?.title ?? chatId,
          chatId,
          msgs,
          preview,
          mode: poster === this.accountId ? rule.mode : 'copy',
          convertAmazon: rule.convertAmazon === true,
          linkStyle: rule.linkStyle ?? 'tag',
          facebookAccount: rule.facebookAccount ?? null,
          owner: this,
          postedBy: poster,
          enqueuedAt: now,
          deadline,
          attempts: 0,
          notBefore: 0,
        };
        this.activity?.arrived({ accountId: this.accountId, ruleId: rule.id, destination: dest.title, count: msgs.length });
        if (poster === this.accountId) {
          this.#queue.push(item);
          continue;
        }
        // another account posts this one: it paces, retries and records the send like any other
        const handed = this.relay ? this.relay(poster, item) : { ok: false, reason: 'Posting with another account is not available here.' };
        if (!handed.ok) this.#fail(item, handed.reason);
      }
    }
    this.#trim(settings);
    this.#persistQueue();
    this.#pump();
  }

  /** Called by the account that read the message: queue it here, to be posted with this account. */
  accept(item) {
    if (this.#stopped) return false;
    const settings = this.getSettings();
    const now = this.clock.now();
    item.enqueuedAt = now;
    item.deadline = now + settings.maxQueueAgeMin * MIN + this.governor.quietRemaining();
    this.#queue.push(item);
    this.#trim(settings);
    this.#persistQueue();
    this.#pump();
    return true;
  }

  #trim(settings) {
    while (this.#queue.length > settings.maxQueue) {
      const old = this.#queue.shift();
      this.#statFor(old).failed += old.msgs.length;
      this.#note(old, 'dropped', { error: 'Queue is full — the oldest message was dropped to keep sending speed safe.' });
    }
  }

  // ---- sending ----------------------------------------------------------------

  #pump() {
    if (this.#pumpPromise || this.#stopped) return this.#pumpPromise;
    this.#pumpPromise = this.#run()
      .catch((err) => this.log.error(`[${this.accountId}] forwarder crashed:`, describeError(err)))
      .finally(() => {
        this.#pumpPromise = null;
      });
    return this.#pumpPromise;
  }

  async #run() {
    while (!this.#stopped && this.#queue.length) {
      const now = this.clock.now();

      let expiredDrops = 0;
      for (let i = 0; i < this.#queue.length; i++) {
        const it = this.#queue[i];
        if (now > it.deadline) {
          this.#queue.splice(i--, 1);
          expiredDrops += 1;
          this.#statFor(it).failed += it.msgs.length;
          this.#note(it, 'dropped', { error: 'Waited too long (rate limit, cooldown or quiet hours) — dropped instead of sending stale content.' });
        }
      }
      if (expiredDrops) this.#persistQueue();
      if (!this.#queue.length) break;

      // First item that may go now; an account-wide block (cooldown, caps, spacing) stops the scan.
      let pick = -1;
      let wait = Infinity;
      let ruleDrops = 0;
      for (let i = 0; i < this.#queue.length; i++) {
        const it = this.#queue[i];
        const rule = this.store.getRule(it.ruleId);
        const reader = (it.owner ?? this).accountId;
        if (!rule || !rule.enabled || rule.accountId !== reader || senderOf(rule) !== this.accountId || !rule.destinations.some((d) => d.id === it.destId)) {
          this.#queue.splice(i--, 1); // rule changed, moved to another account, or removed while queued
          ruleDrops += 1;
          continue;
        }
        it.mode = rule.mode;
        it.convertAmazon = rule.convertAmazon === true;
        it.linkStyle = rule.linkStyle ?? 'tag';
        it.facebookAccount = rule.facebookAccount ?? null;
        const gate = it.notBefore > now ? { waitMs: it.notBefore - now, scope: 'item' } : this.governor.check(it.destId, it.msgs.length, this.#pairKey(it));
        if (gate.waitMs <= 0) {
          pick = i;
          break;
        }
        wait = Math.min(wait, gate.waitMs);
        if (gate.scope === 'account') break;
      }
      if (ruleDrops) this.#persistQueue();
      if (pick === -1) {
        if (this.#queue.length) await this.clock.sleep(Math.min(Math.max(wait, 25), 15_000));
        continue;
      }
      const [item] = this.#queue.splice(pick, 1);
      this.#persistQueue(); // out of the queue now: if the send fails and is retried it comes back with its row
      await this.#send(item);
    }
    this.#download = null; // don't hold a downloaded file in memory while idle
    this.#converted = null;
  }

  #pairKey(item) {
    return `${item.chatId}>${item.destId}`;
  }

  async #peer(id) {
    const bad = this.#unresolvable.get(id);
    if (bad && bad > this.clock.now()) throw Object.assign(new Error('PEER_ID_INVALID'), { errorMessage: 'PEER_ID_INVALID' });
    try {
      return await this.client.getInputEntity(id);
    } catch {
      await this.warm();
    }
    try {
      return await this.client.getInputEntity(id);
    } catch {
      this.#unresolvable.set(id, this.clock.now() + UNRESOLVABLE_TTL);
      throw Object.assign(new Error('PEER_ID_INVALID'), { errorMessage: 'PEER_ID_INVALID' });
    }
  }

  async #send(item) {
    const pairKey = this.#pairKey(item);
    try {
      const peer = await this.#peer(item.destId);
      this.#posted.set(item.destId, this.clock.now());
      if (this.#posted.size > 200) this.#posted.delete(this.#posted.keys().next().value);
      const crossAccount = item.owner && item.owner !== this;
      const amazon = item.convertAmazon ? await this.#amazonFor(item, crossAccount) : null;
      // A forward can't carry a different text, so a message whose links changed is posted again instead.
      // An item that came back from the saved queue holds plain { id, message } records, not live Message objects
      // GramJS recognises: those go out by id, from the chat they came from, which Telegram resolves for us.
      const sent =
        crossAccount || amazon?.converted
          ? await this.#repost(peer, item, amazon)
          : item.resumed
            ? await this.client.forwardMessages(peer, { messages: item.msgs.map((m) => m.id), fromPeer: item.chatId, dropAuthor: item.mode === 'copy' })
            : await this.client.forwardMessages(peer, { messages: item.msgs, dropAuthor: item.mode === 'copy' });
      for (const m of [sent].flat(2)) if (m?.id) this.#remember(`${item.destId}:${m.id}`);
      this.governor.record(item.destId, item.msgs.length, pairKey);
      const stat = this.#statFor(item);
      stat.forwarded += item.msgs.length;
      stat.lastAt = this.clock.now();
      const extra = {};
      if (amazon) extra.amazon = { converted: amazon.converted, shortened: amazon.shortened, problems: amazon.problems };
      if (item.facebookAccount) extra.facebook = await this.#facebookFor(item, amazon); // after the message is out: a Facebook problem must not lose the send
      this.#note(item, 'sent', extra);
    } catch (err) {
      this.#onSendError(item, err, pairKey);
    }
  }

  /**
   * The Amazon links of the messages, converted with the saved tags (once per message, however many chats it goes to).
   * Never throws: a link that can't be converted is left as it was and reported with the reason, because a message that
   * goes out with an old link is better than one that does not go out. { per, converted, problems }
   */
  async #amazonFor(item, crossAccount) {
    const key = `${(item.owner ?? this).accountId}:${item.chatId}:${item.msgs.map((m) => m.id).join(',')}:${item.linkStyle}`; // two routes can send one message on in different styles
    let result = this.#converted?.key === key ? this.#converted.result : null;
    if (!result) {
      try {
        const settings = this.store.getAmazon();
        const per = [];
        const shorten = item.linkStyle === 'short' ? this.#shortener() : null;
        for (const m of item.msgs) per.push(await convertMessage(m.message || '', m.entities, settings, { resolve: this.resolveLink, timeoutMs: this.convertTimeoutMs, shorten }));
        const problems = [...new Map(per.flatMap((r) => r.problems).map((p) => [p.note, p])).values()];
        result = { per, converted: per.reduce((n, r) => n + r.converted, 0), shortened: per.reduce((n, r) => n + r.shortened, 0), problems };
      } catch (err) {
        this.log.warn?.(`[${this.accountId}] could not convert Amazon links:`, describeError(err));
        result = { per: [], converted: 0, shortened: 0, problems: [{ note: "The Amazon links couldn't be checked, so the message was sent as it was." }] };
      }
      this.#converted = { key, result };
    }
    // Polls, locations and the like can't be posted again, so the message goes out as it is (a copy to another account never could)
    const odd = !crossAccount && result.converted ? item.msgs.map(describeMedia).find((i) => i.kind === 'unsupported') : null;
    if (odd) return { ...result, converted: 0, shortened: 0, problems: [...result.problems, { note: `Links in ${odd.label} can't be converted, so it was posted as it is.` }] };
    return result;
  }

  /** Asks Amazon for the short link of a tagged link, but only the first time: a product is shared again and again. */
  #shortener() {
    return async (url) => {
      const known = this.#shortLinks.get(url);
      if (known) return known;
      if (!this.shorten) throw new Error('Short links are not available here.');
      const made = await this.shorten(url);
      if (typeof made !== 'string' || !made) throw new Error("Amazon didn't give a short link.");
      this.#shortLinks.set(url, made);
      if (this.#shortLinks.size > 500) this.#shortLinks.delete(this.#shortLinks.keys().next().value);
      return made;
    };
  }

  /**
   * Post the message to the owner's Facebook profile as well (routes with "also post to Facebook" on). Never throws:
   * a Facebook problem is reported with the send, because a message that reached Telegram is worth posting even when
   * the profile post fails. Each incoming message posts once, however many chats the route sends it to.
   */
  async #facebookFor(item, amazon) {
    if (!this.postToFacebook) return { posted: 0, problems: [{ note: "Posting to Facebook isn't available here." }] };
    const accountId = item.facebookAccount;
    if (!accountId) return { posted: 0, problems: [{ note: 'This route names no Facebook account to post to.' }] };
    // one post per message per account: two routes pointing at different profiles both post, one profile twice does not
    const key = `${(item.owner ?? this).accountId}:${item.chatId}:${item.msgs.map((m) => m.id).join(',')}:${accountId}`;
    if (this.#facebookPosted.has(key)) return { posted: 0, skipped: true }; // another chat this message went to already posted it
    this.#facebookPosted.add(key);
    if (this.#facebookPosted.size > 500) this.#facebookPosted.delete(this.#facebookPosted.values().next().value);
    // the text that goes out: the converted text when the route converted Amazon links, else the message as it came
    const per = amazon?.per ?? [];
    const text = (per.length ? per.map((r) => r.text) : item.msgs.map((m) => m.message || '')).filter(Boolean).join('\n');
    if (!text.trim()) return { posted: 0, problems: [{ note: 'This message has no text to post to Facebook.' }] };
    try {
      const r = await this.postToFacebook(text, null, { accountId });
      // an option Facebook did not honour is worth saying out loud — but the post is already live with its own
      // setting, so it is a note on a successful post, not a failure
      const problems = [];
      if (r?.applied?.privacy === false) problems.push({ note: 'The post went out, but Facebook kept its own audience instead of the one chosen on the Social page.' });
      if (r?.applied?.aiLabel === false) problems.push({ note: 'The post went out, but Facebook kept its own AI-label setting.' });
      return { posted: 1, id: r?.id ?? null, problems };
    } catch (err) {
      this.log.warn?.(`[${this.accountId}] Facebook post failed:`, describeError(err));
      return { posted: 0, problems: [{ note: String(err?.message ?? 'The Facebook post failed.').slice(0, 300) }] };
    }
  }

  /**
   * Post the messages again with this account instead of forwarding them. Needed between two accounts (message ids and
   * file handles belong to the account that received them) and when the links of a message were converted (a forward
   * can't carry a different text). Text is sent with its formatting. Photos and files are downloaded by the reading
   * account and uploaded by this one; when this account received them itself, the file Telegram already has is posted
   * again, which keeps a video playable and costs no download.
   */
  async #repost(peer, item, amazon = null) {
    const parts = item.msgs.map((m, i) => ({ msg: m, info: describeMedia(m), text: amazon?.per[i]?.text ?? (m.message || ''), entities: amazon?.per[i]?.entities ?? m.entities ?? [] }));
    const bad = parts.find((p) => p.info.kind === 'unsupported');
    if (bad) throw new CopyError(`Copying ${bad.info.label} to another account isn't possible.`);

    if (parts.every((p) => p.info.kind === 'text')) {
      const text = parts.map((p) => p.text).filter(Boolean).join('\n');
      if (!text) throw new CopyError('This message has no text or media to copy.');
      const first = parts[0].msg;
      // explicit entities (even none) switch Telegram's text parsing off, so the text goes out exactly as it came in
      return this.client.sendMessage(peer, { message: text, formattingEntities: parts.length === 1 ? parts[0].entities : [], linkPreview: first.media?.className === 'MessageMediaWebPage' });
    }
    if (parts.some((p) => p.info.kind === 'text')) throw new CopyError('Messages mixing text and media in one group can\'t be copied to another account.');

    const files = !item.owner || item.owner === this ? parts.map((p) => ({ info: p.info, file: p.msg.media })) : await this.#fetchFiles(item, parts);
    if (files.length === 1) {
      const { info, file, thumb } = files[0];
      return this.client.sendFile(peer, {
        file,
        caption: parts[0].text,
        formattingEntities: parts[0].entities,
        forceDocument: isPlainFile(info), // videos, GIFs, round videos, voice notes and music stay playable; only real files are sent as files
        attributes: info.attributes,
        thumb,
        voiceNote: Boolean(info.voice),
        videoNote: Boolean(info.round),
      });
    }
    // Album captions go through GramJS's text parser. Rather than turn entities into markup and back (where a stray "<"
    // or "&" in the text would be misread), hand it a parser that returns each caption's text and entities untouched.
    const captions = parts.map((p) => [p.text, p.entities]);
    const verbatim = { parse: (index) => [captions[Number(index)][0], [...captions[Number(index)][1]]], unparse: (text) => text };
    return this.client.sendFile(peer, {
      file: files.map((f) => f.file),
      caption: captions.map((_, i) => String(i)),
      parseMode: verbatim,
      forceDocument: parts.every((p) => isPlainFile(p.info)), // only an album of plain files is sent as files; photos and videos stay media
      attributes: files.map((f) => f.info.attributes ?? []),
    });
  }

  async #fetchFiles(item, parts) {
    const key = `${(item.owner ?? this).accountId}:${item.chatId}:${item.msgs.map((m) => m.id).join(',')}`;
    if (this.#download?.key === key) return this.#download.files;

    const cap = this.maxCopyBytes;
    for (const { info } of parts) {
      if (info.size > cap) throw new CopyError(`This file is ${Math.ceil(info.size / 1048576)} MB, over the ${Math.round(cap / 1048576)} MB limit for copying between accounts.`);
    }
    const files = [];
    let total = 0;
    for (const { msg, info } of parts) {
      let bytes;
      try {
        bytes = await item.owner.client.downloadMedia(msg);
      } catch (err) {
        throw Object.assign(err, { phase: 'download' }); // the reading account failed, not this one
      }
      if (!Buffer.isBuffer(bytes) || bytes.length === 0) throw new CopyError('The account that received this message could not download its media.');
      total += bytes.length;
      if (total > cap) throw new CopyError(`These files add up to more than the ${Math.round(cap / 1048576)} MB limit for copying between accounts.`);
      const name = info.kind === 'photo' ? 'photo.jpg' : info.name;
      // An album can't carry a picture per video (Telegram draws its own there), but a single video keeps its preview.
      const thumb = parts.length === 1 && info.thumb ? await this.#fetchThumb(item.owner, msg, info.thumb) : undefined;
      files.push({ info, file: new CustomFile(name, bytes.length, '', bytes), thumb });
    }
    this.#download = { key, files };
    return files;
  }

  /** The video's preview picture, or undefined. It's cosmetic, so any problem here never stops the copy. */
  async #fetchThumb(owner, msg, size) {
    try {
      const bytes = await owner.client.downloadMedia(msg, { thumb: size });
      if (Buffer.isBuffer(bytes) && bytes.length > 0 && bytes.length <= THUMB_MAX_BYTES) return Object.assign(Buffer.from(bytes), { name: 'thumb.jpg' }); // GramJS reads the name off the buffer
    } catch {
      /* Telegram makes its own preview when none is supplied */
    }
    return undefined;
  }

  #retry(item, kind, delayMs = 0) {
    item.attempts += 1;
    if (item.attempts >= (MAX_ATTEMPTS[kind] ?? 1)) return false;
    item.notBefore = this.clock.now() + delayMs;
    this.#queue.unshift(item); // keep original order: it was the next one to go
    this.#persistQueue();
    return true;
  }

  #fail(item, error, extra = {}) {
    this.#statFor(item).failed += item.msgs.length;
    this.#note(item, 'failed', { error, ...extra });
  }

  #onSendError(item, err, pairKey) {
    const c = classifySendError(err);
    const why = describeError(err);
    const reader = item.owner && item.owner !== this && err?.phase === 'download' ? item.owner : null; // who actually failed
    if (reader && c.kind === 'flood') {
      reader.governor.noteFlood(c.seconds); // slow the account that was asked too much, not the one that posts
      if (this.#retry(item, 'flood', c.seconds * 1000)) this.#note(item, 'held', { error: `Telegram asked the receiving account to wait ${c.seconds}s — retrying then.` });
      else this.#fail(item, `Gave up after repeated flood waits (${c.seconds}s).`);
      return;
    }
    if (reader && c.kind === 'dead') {
      this.#fail(item, 'The Telegram session of the account that received this message is no longer valid.');
      reader.onFatal?.(err);
      return;
    }
    switch (c.kind) {
      case 'flood': {
        const { cooldownMs } = this.governor.noteFlood(c.seconds);
        if (this.#retry(item, 'flood')) this.#note(item, 'held', { error: `Telegram flood wait — pausing this account for ~${Math.ceil(cooldownMs / MIN)} min, then retrying.` });
        else this.#fail(item, `Gave up after repeated flood waits (${c.seconds}s).`);
        break;
      }
      case 'peerflood': {
        const { cooldownMs } = this.governor.notePeerFlood();
        if (this.#retry(item, 'peerflood')) this.#note(item, 'held', { error: `Telegram limited this account — pausing it for ~${Math.ceil(cooldownMs / MIN)} min.` });
        else this.#fail(item, why);
        break;
      }
      case 'slowmode':
        this.governor.noteSlowMode(item.destId, c.seconds);
        if (this.#retry(item, 'slowmode')) this.#note(item, 'held', { error: `Slow mode in ${item.destTitle}: waiting ${c.seconds}s.` });
        else this.#fail(item, why);
        break;
      case 'transient':
        if (this.#retry(item, 'transient', 5000 * 2 ** item.attempts)) this.#note(item, 'held', { error: `Network problem (${why}) — retrying shortly.` });
        else this.#fail(item, why);
        break;
      case 'dead':
        this.#fail(item, 'The Telegram session is no longer valid.');
        this.#queue = [];
        this.#persistQueue(); // the saved copy goes with it: a dead session must not resume its waiting forwards
        this.onFatal?.(err);
        break;
      case 'dest':
      case 'pair': {
        const key = c.kind === 'dest' ? item.destId : pairKey;
        const muted = this.governor.noteRejection(c.kind, key);
        this.#fail(item, why, muted ? { muted: true } : {});
        if (muted) {
          this.#note(item, 'held', { error: `${item.destTitle} rejected 3 messages in a row — pausing it for ${Math.round(muted.untilMs / MIN)} min instead of retrying.` });
        }
        break;
      }
      default:
        this.#fail(item, why);
    }
  }
}
