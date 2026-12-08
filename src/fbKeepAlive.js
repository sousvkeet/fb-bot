// Keeping stored Facebook logins alive.
//
// Facebook drops a session that sits idle, and rotates some of its tokens (datr, xs, wd…) on ordinary visits — a jar
// that keeps sending the old values drifts behind the session it belongs to. Both make a login "expire" while the
// owner's own browser is still signed in, which is how a paste that worked last month comes back dead today.
//
// So this visits facebook.com with each connected account's cookies on a schedule: the visit is the activity that
// keeps the session's window open, and whatever cookies Facebook hands back on the way are folded into the stored
// jar (see FacebookSession.mergeCookies) so the next post sends the tokens Facebook has now, not the ones it had
// when the cookies were first pasted. A visit that comes back saying the login is gone marks the account exactly
// the way a failed post does, so the dashboard says so — instead of the owner finding out from a post that failed.
//
// Accounts already marked expired are skipped: a login Facebook has refused recently is not revived by another
// visit, it is the owner's to fix with fresh cookies.

import { FacebookSession, verifyFacebook } from './fbSession.js';

/**
 * Start the heartbeat over every connected Facebook account. Returns `{ tick, stop }`: `tick` runs one pass and is
 * what the tests call directly; the timer calls it on its own, unref'd so it never holds the process open. The
 * first pass runs a little after boot rather than mid-startup, so a server that restarts refreshes its jars soon
 * without racing everything else that starts at the same time.
 */
export function startFacebookKeepAlive({ store, fetchFn = fetch, intervalMs = 6 * 3_600_000, log = console, startDelayMs = 30_000 } = {}) {
  const tick = async () => {
    for (const a of store.getFacebookAccounts()) {
      const session = FacebookSession.load(a.state);
      if (!session.connected || session.expiredAt) continue; // a marked login is the owner's to fix, not ours to revive
      try {
        const who = await verifyFacebook({ session, fetchFn });
        if (who.verified === false) {
          log.warn?.('facebook keep-alive could not reach Facebook', { id: a.id });
          continue; // a blip is not an answer: neither a refresh nor a mark
        }
        session.mergeCookies(who.setCookies ?? []);
        session.clearExpired();
        session.markRefreshed();
        store.setFacebookAccount(a.id, session.serialize());
        log.info?.('facebook login kept alive', { id: a.id, userId: who.userId ?? null });
      } catch (e) {
        if (e?.status === 409) {
          session.markExpired();
          store.setFacebookAccount(a.id, session.serialize());
          log.warn?.('facebook login expired', { id: a.id });
        } else {
          log.warn?.('facebook keep-alive failed', { id: a.id, error: e?.message ?? String(e) });
        }
      }
    }
  };
  const timer = setInterval(tick, intervalMs);
  timer.unref?.();
  const boot = startDelayMs > 0 ? setTimeout(() => void tick(), startDelayMs) : null;
  boot?.unref?.();
  return { tick, stop: () => { clearInterval(timer); clearTimeout(boot); } };
}