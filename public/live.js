// Live view of the routes. The server tells the page what happens as it happens (Server-Sent Events): a message arrives,
// and later it is sent or fails. A dot runs to the middle of the route's line when the message arrives, waits there (the
// middle lights up) while the message waits for its turn to be sent, then runs on to the last chat when it is sent.
// Without the live feed the page still learns about a forward at its next refresh and shows the second half then.

import { refresh } from './core.js';

export const IN_MS = 900; // arriving: from the first chat to the middle of the line
export const OUT_MS = 900; // leaving: from the middle to the last chat
const FLASH_MS = 2200; // how long "sent" / "failed" stay lit on the route
const BUSY_MAX_MS = 30_000; // a message that never reports back stops looking busy after this
const DUPLICATE_MS = 3000; // the live feed and a refresh can both report the same forward

/**
 * What is going on, per route. No page in here, so it can be tested on its own.
 * A "run" is one message on its way through a route: it arrives, waits, and is then sent or fails.
 */
export class LiveRoutes {
  #runs = []; // { ruleId, arrivedAt, outcome?, outAt?, by? }

  arrived(ruleId, now) {
    this.#prune(now);
    this.#runs.push({ ruleId, arrivedAt: now });
  }

  /**
   * The message left the route: `kind` is "sent" or "failed". `by` is who noticed: the live feed, or a refresh of the
   * page (which only sees the count go up). Returns false when the other one already reported the same forward.
   */
  finished(ruleId, kind, now, by = 'feed') {
    const twin = this.#runs.find((r) => r.ruleId === ruleId && r.outcome === kind && r.by !== by && now - r.outAt < DUPLICATE_MS);
    if (twin) return false;
    this.#prune(now);
    let run = this.#runs.find((r) => r.ruleId === ruleId && !r.outcome); // the one that has waited longest
    if (!run) {
      run = { ruleId, arrivedAt: now - IN_MS }; // its arrival was missed: show only the way out
      this.#runs.push(run);
    }
    run.outcome = kind;
    run.outAt = Math.max(now, run.arrivedAt + IN_MS); // it can't leave before it has arrived
    run.by = by;
    return true;
  }

  /** Dots to draw right now: [{ ruleId, stage: "in" | "out", start }]. */
  shots(now) {
    const out = [];
    for (const r of this.#runs) {
      if (now >= r.arrivedAt && now < r.arrivedAt + IN_MS) out.push({ ruleId: r.ruleId, stage: 'in', start: r.arrivedAt });
      if (r.outcome === 'sent' && now < r.outAt + OUT_MS) out.push({ ruleId: r.ruleId, stage: 'out', start: r.outAt });
    }
    return out;
  }

  /** How the route looks right now: "sent" or "failed" (lit for a moment), "busy" (a message is waiting), or null. */
  state(ruleId, now) {
    let busy = false;
    let lit = null;
    for (const r of this.#runs) {
      if (r.ruleId !== ruleId) continue;
      if (!r.outcome) busy ||= now - r.arrivedAt < BUSY_MAX_MS;
      else {
        const from = r.outcome === 'sent' ? r.outAt + OUT_MS : r.outAt; // a sent message lights the last chat when it gets there
        if (now >= from && now < from + FLASH_MS) lit = r.outcome === 'failed' || !lit ? r.outcome : lit;
      }
    }
    return lit ?? (busy ? 'busy' : null);
  }

  /** Milliseconds until something changes by itself (a dot ends, a light goes out), or null when nothing will. */
  nextChange(now) {
    let next = Infinity;
    const at = (t) => {
      if (t > now) next = Math.min(next, t);
    };
    for (const r of this.#runs) {
      at(r.arrivedAt + IN_MS);
      if (!r.outcome) at(r.arrivedAt + BUSY_MAX_MS);
      else {
        at(r.outAt);
        at(r.outAt + OUT_MS);
        const from = r.outcome === 'sent' ? r.outAt + OUT_MS : r.outAt;
        at(from);
        at(from + FLASH_MS);
      }
    }
    return next === Infinity ? null : next - now;
  }

  #prune(now) {
    this.#runs = this.#runs.filter((r) => (r.outcome ? now < r.outAt + OUT_MS + FLASH_MS : now - r.arrivedAt < BUSY_MAX_MS + FLASH_MS));
    if (this.#runs.length > 200) this.#runs.splice(0, this.#runs.length - 200);
  }
}

const routes = new LiveRoutes();
let root = null;
let timer = null;
let source = null;

const reducedMotion = () => globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;

/**
 * Show the current picture on the page: light the routes that are busy / just sent / just failed (these are plain styles,
 * so they also work for people who asked their device for less motion), and draw the dots that are on their way.
 * Safe to call as often as you like, and after every redraw of the page, which starts from nothing each time.
 */
export function applyLive(container = root, now = Date.now()) {
  if (!container) return;
  root = container;
  for (const card of container.querySelectorAll('.route[data-rule]')) {
    const state = routes.state(card.dataset.rule, now);
    if (state) card.dataset.live = state;
    else delete card.dataset.live;
  }
  if (!reducedMotion()) for (const shot of routes.shots(now)) draw(container, shot, now);

  clearTimeout(timer);
  const wait = routes.nextChange(now);
  if (wait !== null) timer = setTimeout(() => applyLive(root), wait + 30);
}

function draw(container, shot, now) {
  const wire = container.querySelector(`.route[data-rule="${CSS.escape(shot.ruleId)}"] .wire`);
  const key = `${shot.stage}:${shot.start}`;
  if (!wire || wire.querySelector(`[data-shot="${key}"]`)) return;

  const vertical = globalThis.matchMedia?.('(max-width: 680px)').matches === true; // on a phone the line runs downwards
  const axis = vertical ? 'top' : 'left';
  const middle = 'calc(50% - 5px)';
  const end = vertical ? 'calc(100% - 16px)' : 'calc(100% - 14px)';
  const dot = document.createElement('span');
  dot.className = `wire__dot${shot.stage === 'out' && wire.classList.contains('wire--convert') ? ' wire__dot--yours' : ''}`;
  dot.dataset.shot = key;
  wire.append(dot);

  const frames =
    shot.stage === 'in'
      ? [{ [axis]: '0px', opacity: 0 }, { opacity: 1, offset: 0.2 }, { [axis]: middle, opacity: 1 }]
      : [{ [axis]: middle, opacity: 0 }, { opacity: 1, offset: 0.1 }, { opacity: 1, offset: 0.85 }, { [axis]: end, opacity: 0 }];
  const animation = dot.animate(frames, { duration: shot.stage === 'in' ? IN_MS : OUT_MS, easing: 'linear', fill: 'both' });
  animation.currentTime = now - shot.start; // a redraw in the middle of a run carries on from where it was
  animation.onfinish = () => dot.remove();
}

/** A refresh saw this route's count go up. If the live feed has not said so already, show it now. */
export function noticeForwarded(ruleId, now = Date.now()) {
  routes.finished(ruleId, 'sent', now, 'refresh');
}

function handle(event) {
  const now = Date.now();
  if (event.type === 'arrived' && event.ruleId) routes.arrived(event.ruleId, now);
  else if (event.type === 'activity' && event.entry?.ruleId) {
    const { kind, ruleId } = event.entry;
    if (kind === 'sent') routes.finished(ruleId, 'sent', now);
    else if (kind === 'failed' || kind === 'dropped') routes.finished(ruleId, 'failed', now);
    // "held" means it is still waiting its turn: the route keeps looking busy
    refresh(); // the lists and counters catch up now, not at the next refresh
  } else return;
  applyLive(root, now);
}

/** Listen to the server. The browser reconnects by itself when the connection drops. */
export function startLive(container) {
  stopLive();
  root = container;
  if (typeof EventSource === 'undefined') return;
  source = new EventSource('/api/events');
  source.onmessage = (m) => {
    try {
      handle(JSON.parse(m.data));
    } catch {
      /* a message that is not ours to read */
    }
  };
}

export function stopLive() {
  source?.close();
  source = null;
  clearTimeout(timer);
}
