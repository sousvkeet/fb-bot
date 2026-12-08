/**
 * Pure helpers for forwarding rules: validation, loop detection and filter matching.
 * Kept free of Telegram/IO so they are trivially testable.
 */

export const MODES = ['forward', 'copy']; // copy = forward without the "Forwarded from" header

/** The account that posts for a rule: the one that listens, unless the rule says another account sends. */
export const senderOf = (rule) => rule.destAccountId || rule.accountId;
export const CONTENT_TYPES = ['all', 'text', 'media'];
export const LINK_STYLES = ['tag', 'short']; // what an Amazon link is turned into: the full link with your tag, or Amazon's short link for it

const ID_RE = /^-?\d{1,20}$/;
const FB_ACCOUNT_RE = /^[\w-]{1,64}$/;
const MAX_KEYWORDS = 50;
const MAX_KEYWORD_LEN = 200;
const MAX_CHATS = 50;

export class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'ValidationError';
  }
}

function cleanChats(list, label) {
  if (!Array.isArray(list) || list.length === 0) throw new ValidationError(`Pick at least one ${label}.`);
  if (list.length > MAX_CHATS) throw new ValidationError(`Too many ${label}s (max ${MAX_CHATS}).`);
  const seen = new Set();
  const out = [];
  for (const c of list) {
    const id = String(c?.id ?? '').trim();
    if (!ID_RE.test(id)) throw new ValidationError(`Invalid chat id for ${label}.`);
    if (seen.has(id)) continue;
    seen.add(id);
    out.push({ id, title: String(c?.title ?? id).slice(0, 120) });
  }
  return out;
}

function cleanKeywords(value) {
  const raw = Array.isArray(value) ? value : String(value ?? '').split(/[\n,]/);
  const out = [];
  for (const k of raw) {
    const t = String(k).trim();
    if (!t) continue;
    if (t.length > MAX_KEYWORD_LEN) throw new ValidationError(`Keyword too long (max ${MAX_KEYWORD_LEN} chars).`);
    if (!out.some((x) => x.toLowerCase() === t.toLowerCase())) out.push(t);
  }
  if (out.length > MAX_KEYWORDS) throw new ValidationError(`Too many keywords (max ${MAX_KEYWORDS}).`);
  return out;
}

/** Validate + normalise user input into the stored rule shape (without id/createdAt). */
export function normalizeRule(input) {
  const accountId = String(input?.accountId ?? '').trim();
  if (!accountId) throw new ValidationError('Choose an account.');

  // Optional: another account posts the copies (messages are read on `accountId`, posted by `destAccountId`).
  const postingAccount = String(input?.destAccountId ?? '').trim();
  const cross = Boolean(postingAccount) && postingAccount !== accountId;

  const sources = cleanChats(input.sources, 'source');
  const destinations = cleanChats(input.destinations, 'destination');

  // Between two accounts a private chat id is not the same conversation (each account has its own chat with a bot or
  // person), so only group/channel ids (negative: shared by everyone) can make a route feed itself.
  const overlap = sources.find((s) => destinations.some((d) => d.id === s.id && (!cross || d.id.startsWith('-'))));
  if (overlap) {
    throw new ValidationError(`"${overlap.title}" can't be both a source and a destination (it would forward to itself forever).`);
  }

  let mode = input.mode ?? 'forward';
  if (!MODES.includes(mode)) throw new ValidationError('Mode must be "forward" or "copy".');
  // A forward keeps a pointer to the original message, which only exists for the account that received it.
  if (cross) mode = 'copy';
  // Changing the links changes the text, and a forward can't carry a different text: it has to be posted as a copy.
  const convertAmazon = input.convertAmazon === true;
  if (convertAmazon) mode = 'copy';
  const linkStyle = input.linkStyle ?? 'tag';
  if (!LINK_STYLES.includes(linkStyle)) throw new ValidationError('Link style must be "tag" (the full link with your tag) or "short" (Amazon\'s short link).');
  // Post the message to the owner's Facebook profile as well. Independent of the Telegram mode: it is an extra stop,
  // not a change to how the message reaches its Telegram destination. Null = off; anything else names the connected
  // account the post goes to.
  const facebookAccount = input.facebookAccount == null || typeof input.facebookAccount === 'boolean' ? null : String(input.facebookAccount).trim() || null;
  if (facebookAccount && !FB_ACCOUNT_RE.test(facebookAccount)) throw new ValidationError('That Facebook account is not one of yours.');

  const f = input.filters ?? {};
  const content = f.content ?? 'all';
  if (!CONTENT_TYPES.includes(content)) throw new ValidationError('Content filter must be all, text or media.');

  const name = String(input.name ?? '').trim().slice(0, 80) || `${sources[0].title} → ${destinations[0].title}`;

  return {
    accountId,
    destAccountId: cross ? postingAccount : null,
    name,
    enabled: input.enabled !== false,
    mode,
    convertAmazon,
    linkStyle,
    facebookAccount,
    sources,
    destinations,
    filters: { include: cleanKeywords(f.include), exclude: cleanKeywords(f.exclude), content },
  };
}

const CHAIN_NOTE = "Forwarding chains aren't supported — messages posted by this app are never re-forwarded.";

/**
 * Chains (A→B and B→C) and cycles (A→B and B→A) are rejected: messages that this app posts are never re-forwarded by
 * the account that posted them, so a chain would silently not work and a cycle is a footgun.
 *
 * With routes that post from another account there is one more way to loop: a group or channel is the same chat for
 * every account, so account X's post can be read by account Y, whose route posts back into a chat that X reads.
 * That is only caught by following the routes around, so that is what the second check does.
 */
export function findLoopConflict(rule, otherRules) {
  if (!rule.enabled) return null;
  const others = otherRules.filter((o) => o.enabled && o.id !== rule.id);

  // same account on both ends: what `from` posts is read by `to`'s own account, which ignores posts of its own
  const sameAccountFeeds = (from, to) => (senderOf(from) === to.accountId ? to.sources.find((s) => from.destinations.some((d) => d.id === s.id)) : undefined);
  for (const other of others) {
    const feedsOther = sameAccountFeeds(rule, other);
    if (feedsOther) return `"${feedsOther.title}" is a destination here but a source in rule "${other.name}". ${CHAIN_NOTE}`;
    const fedByOther = sameAccountFeeds(other, rule);
    if (fedByOther) return `"${fedByOther.title}" is a source here but a destination in rule "${other.name}". ${CHAIN_NOTE}`;
  }

  // different accounts: follow shared (negative-id) chats from this rule around and see whether they lead back to it
  const sharedHop = (from, to) => (senderOf(from) !== to.accountId ? to.sources.find((s) => s.id.startsWith('-') && from.destinations.some((d) => d.id === s.id)) : undefined);
  const all = [rule, ...others];
  const seen = new Set([rule.id]);
  const walk = (from, path) => {
    for (const next of all) {
      const hop = sharedHop(from, next);
      if (!hop) continue;
      if (next.id === rule.id) return `"${hop.title}" would send messages around in a circle: ${[...path, next].map((r) => `"${r.name}"`).join(' → ')}. Accounts read each other's posts in shared chats, so this would repeat forever.`;
      if (seen.has(next.id)) continue;
      seen.add(next.id);
      const found = walk(next, [...path, next]);
      if (found) return found;
    }
    return null;
  };
  return walk(rule, [rule]);
}

/** `info` = { text: string, hasMedia: boolean } describing a message (or album). */
export function matchesFilters(filters, info) {
  const { include = [], exclude = [], content = 'all' } = filters ?? {};
  if (content === 'text' && info.hasMedia) return false;
  if (content === 'media' && !info.hasMedia) return false;

  const text = (info.text ?? '').toLowerCase();
  if (exclude.some((k) => text.includes(k.toLowerCase()))) return false;
  if (include.length > 0 && !include.some((k) => text.includes(k.toLowerCase()))) return false;
  return true;
}

/**
 * Rules saved before Facebook accounts existed carried a boolean switch; the stored shape now names the account.
 * An old "on" becomes the first connected account (or nothing, when none is connected any more).
 */
export function migrateFacebookRule(rule, firstAccountId) {
  if (!rule || rule.postToFacebook === undefined) return rule;
  const { postToFacebook, ...rest } = rule;
  return { ...rest, facebookAccount: postToFacebook === true ? firstAccountId : null };
}
