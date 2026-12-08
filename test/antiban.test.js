import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { errors } from 'telegram';
import { Governor, PRESETS, classifySendError, defaultSettings, normalizeSettings, quietRemainingMs } from '../src/antiban.js';
import { ValidationError } from '../src/rules.js';
import { mkSettings } from './helpers.js';

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const T0 = 1_700_000_000_000; // 2023-11-14T22:13:20Z

/** A Governor on a clock the test controls. `random` is fixed (0 by default) so numbers are exact. */
function make(overrides = {}, opts = {}) {
  const clock = { t: T0 };
  const settings = mkSettings(overrides);
  const changes = [];
  const g = new Governor({
    getSettings: () => settings,
    now: () => clock.t,
    random: () => opts.random ?? 0,
    sessionStartedAt: opts.sessionStartedAt ?? T0,
    state: opts.state,
    onChange: (k) => changes.push(k),
  });
  return { g, clock, settings, changes };
}

// ---- settings --------------------------------------------------------------------------

describe('settings', () => {
  test('defaults to the conservative preset', () => {
    const d = defaultSettings();
    assert.equal(d.preset, 'safe');
    assert.equal(d.enabled, true);
    assert.equal(d.warmup, true);
    assert.deepEqual(normalizeSettings({}).preset, 'safe');
  });

  test('presets load their numbers; editing any number makes it "custom"', () => {
    const fast = normalizeSettings({ preset: 'fast' });
    assert.equal(fast.perMinute, PRESETS.fast.perMinute);
    assert.equal(fast.preset, 'fast');
    assert.equal(normalizeSettings({ preset: 'fast', perMinute: 7 }).preset, 'custom');
    assert.equal(normalizeSettings({ perMinute: 10 }, defaultSettings()).preset, 'safe', 'same numbers as safe → still safe');
  });

  test('every preset is internally consistent and ordered safe < balanced < fast', () => {
    for (const p of Object.keys(PRESETS)) assert.doesNotThrow(() => normalizeSettings({ preset: p }));
    for (const k of ['perMinute', 'perHour', 'perDay', 'perDestPerMinute']) {
      assert.ok(PRESETS.safe[k] < PRESETS.balanced[k] && PRESETS.balanced[k] < PRESETS.fast[k], k);
    }
    assert.ok(PRESETS.safe.minDelayMs > PRESETS.balanced.minDelayMs && PRESETS.balanced.minDelayMs > PRESETS.fast.minDelayMs);
  });

  test('rejects nonsense with a message that names the field', () => {
    assert.throws(() => normalizeSettings({ perMinute: 0 }), /Messages per minute must be a whole number between 1 and 120/);
    assert.throws(() => normalizeSettings({ perDay: 'lots' }), /Messages per day/);
    assert.throws(() => normalizeSettings({ perHour: 1.5 }), /Messages per hour/);
    assert.throws(() => normalizeSettings({ minDelayMs: 5000, maxDelayMs: 1000 }), /Maximum delay/);
    assert.throws(() => normalizeSettings({ preset: 'yolo' }), /Unknown preset/);
    assert.throws(() => normalizeSettings({ quietHours: { start: '25:00' } }), /HH:MM/);
    assert.throws(() => normalizeSettings({ quietHours: { timezone: 'Mars/Olympus' } }), /time zone/);
    assert.throws(() => normalizeSettings({ quietHours: { enabled: true, start: '08:00', end: '08:00' } }), /same/);
    assert.throws(() => normalizeSettings({ maxQueue: 5 }), ValidationError);
  });

  test('partial quiet-hours updates merge with what is stored', () => {
    const base = normalizeSettings({ quietHours: { enabled: true, start: '23:00', end: '06:00', timezone: 'UTC' } });
    const next = normalizeSettings({ quietHours: { end: '07:00' } }, base);
    assert.deepEqual(next.quietHours, { enabled: true, start: '23:00', end: '07:00', timezone: 'UTC' });
  });
});

// ---- classification ----------------------------------------------------------------------

describe('classifySendError', () => {
  test('uses the real GramJS error classes', () => {
    assert.deepEqual(classifySendError(new errors.FloodWaitError({ capture: 42 })), { kind: 'flood', seconds: 42 });
    assert.deepEqual(classifySendError(new errors.SlowModeWaitError({ capture: 15 })), { kind: 'slowmode', seconds: 15 });
    assert.equal(classifySendError(new errors.RPCError('PEER_FLOOD', undefined, 400)).kind, 'peerflood');
    assert.equal(classifySendError(new errors.RPCError('AUTH_KEY_UNREGISTERED', undefined, 401)).kind, 'dead');
    assert.equal(classifySendError(new errors.RPCError('CHAT_FORWARDS_RESTRICTED', undefined, 400)).kind, 'pair');
    for (const c of ['CHAT_WRITE_FORBIDDEN', 'USER_BANNED_IN_CHANNEL', 'CHANNEL_PRIVATE', 'PEER_ID_INVALID']) {
      assert.equal(classifySendError(new errors.RPCError(c, undefined, 400)).kind, 'dest', c);
    }
    assert.equal(classifySendError(new Error('Cannot send requests while disconnected')).kind, 'transient');
    assert.equal(classifySendError(new errors.TimedOutError('x')).kind, 'transient');
    assert.equal(classifySendError(new Error('something odd')).kind, 'other');
  });

  test('a slow-mode wait is not mistaken for a flood wait (they need different handling)', () => {
    assert.equal(classifySendError(new errors.SlowModeWaitError({ capture: 5 })).kind, 'slowmode');
    assert.equal(classifySendError(new errors.FloodWaitError({ capture: 5 })).kind, 'flood');
  });
});

// ---- quiet hours ---------------------------------------------------------------------------

describe('quiet hours', () => {
  const q = (start, end, timezone = 'UTC', enabled = true) => ({ enabled, start, end, timezone });

  test('inside, outside, and disabled', () => {
    assert.equal(quietRemainingMs(T0, q('22:00', '23:00')), 46 * MIN + 40 * SEC + SEC, '22:13:20 → 23:00 (+1 s)');
    assert.equal(quietRemainingMs(T0, q('08:00', '09:00')), 0);
    assert.equal(quietRemainingMs(T0, q('22:00', '23:00', 'UTC', false)), 0);
  });

  test('a window that wraps past midnight', () => {
    assert.ok(quietRemainingMs(T0, q('22:00', '07:00')) > 8 * HOUR, '22:13 is inside 22:00–07:00');
    assert.equal(quietRemainingMs(T0 + 9 * HOUR, q('22:00', '07:00')), 0, '07:13 is outside');
    assert.ok(quietRemainingMs(T0 + 3 * HOUR, q('22:00', '07:00')) > 0, '01:13 is inside');
  });

  test('uses the configured time zone, not the server\'s', () => {
    // 22:13 UTC is 03:43 in Asia/Kolkata (UTC+5:30)
    assert.ok(quietRemainingMs(T0, q('02:00', '05:00', 'Asia/Kolkata')) > 0);
    assert.equal(quietRemainingMs(T0, q('02:00', '05:00', 'UTC')), 0);
  });
});

// ---- Governor: proactive pacing ----------------------------------------------------------------

describe('Governor pacing', () => {
  test('idle account may send immediately', () => {
    assert.deepEqual(make().g.check('d'), { waitMs: 0 });
  });

  test('human-like spacing: delay is drawn between min and max', () => {
    for (const [random, expected] of [[0, 2000], [1, 6000], [0.5, 4000]]) {
      const { g, clock } = make({ minDelayMs: 2000, maxDelayMs: 6000 }, { random });
      g.record('d');
      const gate = g.check('d');
      assert.equal(gate.waitMs, expected);
      assert.equal(gate.scope, 'account');
      clock.t += expected;
      assert.equal(g.check('d').waitMs, 0);
    }
  });

  test('per-minute cap counts messages (albums count as their size) and reports when room frees up', () => {
    const { g, clock } = make({ perMinute: 5 });
    g.record('d', 3);
    clock.t += 10 * SEC;
    g.record('d', 2);
    const gate = g.check('d', 1);
    assert.equal(gate.scope, 'account');
    assert.match(gate.reason, /per-minute limit \(5\)/);
    assert.equal(gate.waitMs, 50 * SEC, 'the first 3 expire 60 s after they were sent');
    assert.equal(g.check('d', 3).waitMs, 50 * SEC, 'a 3-message album needs exactly those 3 slots');
    clock.t += 50 * SEC;
    assert.equal(g.check('d', 3).waitMs, 0);
  });

  test('an album bigger than the cap is not stuck forever when the account is idle', () => {
    const { g } = make({ perMinute: 5 });
    assert.equal(g.check('d', 10).waitMs, 0);
  });

  test('per-hour cap, with the exact wait until the oldest minute leaves the window', () => {
    const { g, clock } = make({ perHour: 5 });
    for (let i = 0; i < 5; i++) {
      g.record('d');
      clock.t += MIN;
    }
    const gate = g.check('d');
    assert.match(gate.reason, /hourly limit \(5\)/);
    const expected = (Math.floor(T0 / MIN) + 60) * MIN - clock.t;
    assert.equal(gate.waitMs, expected);
    clock.t += expected;
    assert.equal(g.check('d').waitMs, 0);
  });

  test('per-day cap', () => {
    const { g, clock } = make({ perDay: 10 });
    g.record('d', 10);
    clock.t += 2 * HOUR;
    const gate = g.check('d');
    assert.match(gate.reason, /daily limit \(10\)/);
    assert.ok(gate.waitMs > 21 * HOUR && gate.waitMs <= 22 * HOUR);
  });

  test('per-chat cap only blocks that chat', () => {
    const { g } = make({ perDestPerMinute: 2 });
    g.record('A');
    g.record('A');
    const a = g.check('A');
    assert.equal(a.scope, 'dest');
    assert.match(a.reason, /per-chat limit/);
    assert.equal(g.check('B').waitMs, 0, 'another chat is unaffected');
  });
});

describe('Governor warm-up', () => {
  const warm = { warmup: true, warmupStartPerDay: 50, perDay: 1000 };

  test('a fresh session starts at the low cap and the cap doubles every day', () => {
    const { g, clock } = make(warm);
    assert.deepEqual(g.snapshot().warmup, { day: 1, cap: 50, target: 1000 });
    g.record('d', 50);
    const gate = g.check('d');
    assert.match(gate.reason, /warm-up daily limit \(50\)/);

    clock.t = T0 + DAY + MIN;
    assert.equal(g.snapshot().dayCap, 100);
    assert.equal(g.snapshot().warmup.day, 2);
    clock.t = T0 + 3 * DAY;
    assert.equal(g.snapshot().dayCap, 400);
  });

  test('warm-up ends once the cap reaches the configured daily limit', () => {
    const { g, clock } = make(warm);
    clock.t = T0 + 5 * DAY; // 50 × 2^5 = 1600 ≥ 1000
    assert.equal(g.snapshot().dayCap, 1000);
    assert.equal(g.snapshot().warmup, null);
  });

  test('turning warm-up off removes the ramp', () => {
    const { g } = make({ ...warm, warmup: false });
    assert.equal(g.snapshot().dayCap, 1000);
  });

  test('re-login restarts the ramp', () => {
    const { g, clock } = make(warm, { sessionStartedAt: T0 - 10 * DAY });
    assert.equal(g.snapshot().warmup, null);
    g.setSessionStart(clock.t);
    assert.equal(g.snapshot().dayCap, 50);
  });
});

describe('Governor quiet hours', () => {
  test('blocks the whole account until the window ends', () => {
    const { g } = make({ quietHours: { enabled: true, start: '22:00', end: '23:00', timezone: 'UTC' } });
    const gate = g.check('d');
    assert.equal(gate.scope, 'account');
    assert.match(gate.reason, /quiet hours/);
    assert.equal(gate.waitMs, g.quietRemaining());
    assert.ok(g.snapshot().quietUntil > T0);
  });
});

// ---- Governor: reacting to Telegram -------------------------------------------------------------

describe('Governor floods', () => {
  test('waits longer than Telegram asked, and longer again on each repeat (capped at 6 h)', () => {
    const { g, clock } = make();
    const first = g.noteFlood(10);
    assert.equal(first.cooldownMs, 10 * SEC * 1.2 + 5 * SEC, '12 s + 5 s margin (jitter is 0 here)');
    assert.equal(g.check('d').scope, 'account');
    clock.t += first.cooldownMs;
    assert.equal(g.check('d').waitMs, 0);

    assert.equal(g.noteFlood(10).cooldownMs, 2 * 17 * SEC, 'second flood within 24 h doubles');
    clock.t += 2 * 17 * SEC;
    assert.equal(g.noteFlood(10).cooldownMs, 4 * 17 * SEC, 'third quadruples');

    const huge = make().g.noteFlood(100_000);
    assert.equal(huge.cooldownMs, 6 * HOUR);
  });

  test('after a flood everything is paced slower (×2 per strike, max ×8) for 6 hours', () => {
    const { g, clock } = make({ perMinute: 20, minDelayMs: 1000, maxDelayMs: 1000 });
    assert.equal(g.slowFactor(), 1);
    g.noteFlood(1);
    assert.equal(g.slowFactor(), 2);
    assert.equal(g.snapshot().perMinute, 10);
    clock.t += HOUR; // cooldown is over, slowdown is not
    g.record('d');
    assert.equal(g.check('d').waitMs, 2000, 'spacing doubled');
    g.noteFlood(1);
    g.noteFlood(1);
    g.noteFlood(1);
    assert.equal(g.slowFactor(), 8);

    clock.t += 6 * HOUR + SEC;
    assert.equal(g.slowFactor(), 1, 'recovers');
  });

  test('PEER_FLOOD: 1 h, doubling per repeat within 24 h, never more than 24 h', () => {
    const { g } = make();
    const waits = Array.from({ length: 7 }, () => g.notePeerFlood().cooldownMs);
    assert.deepEqual(waits, [HOUR, 2 * HOUR, 4 * HOUR, 8 * HOUR, 16 * HOUR, DAY, DAY]);
    assert.match(g.snapshot().cooldownReason, /PEER_FLOOD/);
  });

  test('PEER_FLOOD strikes older than 24 h are forgotten, so the escalation starts over', () => {
    const { g, clock } = make();
    g.notePeerFlood();
    g.notePeerFlood();
    clock.t += DAY + HOUR;
    assert.equal(g.notePeerFlood().cooldownMs, HOUR);
  });

  test('a second flood during a cooldown never shortens it', () => {
    const { g } = make();
    g.noteFlood(1000);
    const long = g.snapshot().cooldownUntil;
    g.noteFlood(1);
    assert.equal(g.snapshot().cooldownUntil, long);
  });

  test('cooldown blocks even when proactive pacing is switched off', () => {
    const { g } = make({ enabled: false });
    assert.equal(g.check('d').waitMs, 0);
    g.noteFlood(30);
    assert.ok(g.check('d').waitMs > 30 * SEC);
  });

  test('with proactive pacing off there are no caps or spacing', () => {
    const { g } = make({ enabled: false, perMinute: 1, minDelayMs: 5000, maxDelayMs: 5000 });
    g.record('d', 50);
    assert.equal(g.check('d', 50).waitMs, 0);
  });
});

describe('Governor per-chat protection', () => {
  test('slow mode pauses only that chat, then clears', () => {
    const { g, clock } = make();
    g.noteSlowMode('A', 10);
    const a = g.check('A');
    assert.equal(a.scope, 'dest');
    assert.ok(a.waitMs >= 10 * SEC);
    assert.equal(g.check('B').waitMs, 0);
    clock.t += 12 * SEC;
    assert.equal(g.check('A').waitMs, 0);
  });

  test('3 rejections in a row mute a chat for 1 h, the next round for 2 h', () => {
    const { g, clock } = make();
    assert.equal(g.noteRejection('dest', 'D'), null);
    assert.equal(g.noteRejection('dest', 'D'), null);
    assert.deepEqual(g.noteRejection('dest', 'D'), { untilMs: HOUR });
    assert.equal(g.check('D').scope, 'dest');
    assert.equal(g.check('other').waitMs, 0);
    assert.deepEqual(g.snapshot().mutedChats.map((m) => m.id), ['D']);

    clock.t += HOUR + SEC;
    assert.equal(g.check('D').waitMs, 0);
    g.noteRejection('dest', 'D');
    g.noteRejection('dest', 'D');
    assert.deepEqual(g.noteRejection('dest', 'D'), { untilMs: 2 * HOUR });
  });

  test('a success in between resets the count', () => {
    const { g } = make();
    g.noteRejection('dest', 'D');
    g.noteRejection('dest', 'D');
    g.record('D');
    assert.equal(g.noteRejection('dest', 'D'), null);
  });

  test('a source→destination pair can be muted without muting the destination for everyone', () => {
    const { g } = make();
    for (let i = 0; i < 3; i++) g.noteRejection('pair', 'S>D');
    assert.equal(g.check('D', 1, 'S>D').scope, 'dest');
    assert.equal(g.check('D', 1, 'OTHER>D').waitMs, 0);
  });
});

describe('Governor persistence', () => {
  test('cooldown and usage survive a restart', () => {
    const a = make({ perDay: 100 });
    a.g.record('d', 7);
    a.g.noteFlood(60);
    const saved = JSON.parse(JSON.stringify(a.g.exportState())); // must be plain JSON

    const b = make({ perDay: 100 }, { state: saved });
    assert.equal(b.g.snapshot().sentDay, 7);
    assert.equal(b.g.check('d').scope, 'account', 'still cooling down after the restart');
    assert.equal(b.g.slowFactor(), 2, 'and still slowed down');
  });

  test('state older than 24 h is discarded on export', () => {
    const { g, clock } = make();
    g.record('d', 5);
    g.noteFlood(1);
    clock.t += DAY + HOUR;
    assert.deepEqual(g.exportState(), { cooldownUntil: g.exportState().cooldownUntil, cooldownReason: g.exportState().cooldownReason, strikes: [], buckets: {} });
  });

  test('garbage in a stored state is ignored rather than trusted', () => {
    const { g } = make({}, { state: { cooldownUntil: 'soon', strikes: [null, { t: 'x' }, { t: T0 - 1000, kind: 'flood' }], buckets: undefined } });
    assert.equal(g.check('d').waitMs, 0);
    assert.equal(g.slowFactor(), 2, 'the one valid strike counts');
  });

  test('onChange: cooldowns are flagged critical (persist now), usage is not', () => {
    const { g, changes } = make();
    g.record('d');
    g.noteFlood(1);
    g.notePeerFlood();
    assert.deepEqual(changes, ['usage', 'critical', 'critical']);
  });
});

describe('Governor snapshot', () => {
  test('reports usage, limits and state for the dashboard', () => {
    const { g } = make({ perMinute: 10, perHour: 100, perDay: 500 });
    g.record('d', 3);
    const s = g.snapshot();
    assert.deepEqual(
      { proactive: s.proactive, sentMinute: s.sentMinute, sentHour: s.sentHour, sentDay: s.sentDay, perMinute: s.perMinute, perHour: s.perHour, dayCap: s.dayCap, slowFactor: s.slowFactor, cooldownUntil: s.cooldownUntil, quietUntil: s.quietUntil },
      { proactive: true, sentMinute: 3, sentHour: 3, sentDay: 3, perMinute: 10, perHour: 100, dayCap: 500, slowFactor: 1, cooldownUntil: 0, quietUntil: 0 },
    );
    assert.equal(s.warmup, null);
    assert.deepEqual(s.mutedChats, []);
  });
});
