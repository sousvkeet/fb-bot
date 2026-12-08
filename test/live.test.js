// The dashboard's live view: which messages are on their way through which route, and how each route should look.
// (public/live.js keeps the bookkeeping apart from the page, so it runs here without a browser.)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IN_MS, LiveRoutes, OUT_MS } from '../public/live.js';

const T = 1_000_000;

test('a message that arrives runs to the middle of the line, and the route looks busy until it is sent', () => {
  const live = new LiveRoutes();
  live.arrived('r1', T);
  assert.deepEqual(live.shots(T + 100), [{ ruleId: 'r1', stage: 'in', start: T }]);
  assert.deepEqual(live.shots(T + IN_MS), [], 'the dot has arrived and waits behind the mark');
  assert.equal(live.state('r1', T + 100), 'busy');
  assert.equal(live.state('r1', T + 20_000), 'busy', 'it waits for its turn as long as it takes');
  assert.equal(live.state('r1', T + 31_000), null, 'but a message that never reports back stops looking busy');
  assert.equal(live.state('r2', T + 100), null, 'other routes are not affected');
});

test('when it is sent the dot runs on to the last chat, which lights up when the dot gets there', () => {
  const live = new LiveRoutes();
  live.arrived('r1', T);
  assert.equal(live.finished('r1', 'sent', T + 5000), true);
  assert.deepEqual(live.shots(T + 5100), [{ ruleId: 'r1', stage: 'out', start: T + 5000 }]);
  assert.deepEqual(live.shots(T + 5000 + OUT_MS), []);
  assert.equal(live.state('r1', T + 5100), null, 'no longer busy, and not lit yet: the dot is still on its way');
  assert.equal(live.state('r1', T + 5000 + OUT_MS), 'sent');
  assert.equal(live.state('r1', T + 5000 + OUT_MS + 5000), null, 'the light goes out by itself');
});

test('a message sent before its dot has reached the middle waits for it, so the two halves follow each other', () => {
  const live = new LiveRoutes();
  live.arrived('r1', T);
  live.finished('r1', 'sent', T + 100);
  assert.deepEqual(live.shots(T + 100), [{ ruleId: 'r1', stage: 'in', start: T }, { ruleId: 'r1', stage: 'out', start: T + IN_MS }], 'the way out is drawn ahead of time, to start when the dot is in the middle');
});

test('a forward whose arrival was missed shows only the way out', () => {
  const live = new LiveRoutes();
  live.finished('r1', 'sent', T);
  assert.deepEqual(live.shots(T + 1), [{ ruleId: 'r1', stage: 'out', start: T }]);
});

test('a failure lights the route at once and sends no dot to the last chat', () => {
  const live = new LiveRoutes();
  live.arrived('r1', T);
  live.finished('r1', 'failed', T + 3000);
  assert.equal(live.state('r1', T + 3001), 'failed');
  assert.deepEqual(live.shots(T + 3001), []);
  assert.equal(live.state('r1', T + 3000 + 5000), null);
});

test('several messages are told apart: the one that has waited longest is the one that leaves first', () => {
  const live = new LiveRoutes();
  live.arrived('r1', T);
  live.arrived('r1', T + 500);
  live.finished('r1', 'sent', T + 4000);
  assert.equal(live.state('r1', T + 4001), 'busy', 'the second one is still waiting');
  live.finished('r1', 'sent', T + 8000);
  assert.equal(live.state('r1', T + 8001), null);
});

test('the live feed and a page refresh can both report one forward: it is shown once, whichever comes first', () => {
  const a = new LiveRoutes();
  a.arrived('r1', T);
  assert.equal(a.finished('r1', 'sent', T + 3000, 'feed'), true);
  assert.equal(a.finished('r1', 'sent', T + 4500, 'refresh'), false);

  const b = new LiveRoutes();
  b.arrived('r1', T);
  assert.equal(b.finished('r1', 'sent', T + 3000, 'refresh'), true);
  assert.equal(b.finished('r1', 'sent', T + 3400, 'feed'), false, 'an open run was closed by the refresh; the feed must not start another');
  assert.equal(b.shots(T + 3500).filter((s) => s.stage === 'out').length, 1);

  const c = new LiveRoutes();
  assert.equal(c.finished('r1', 'sent', T, 'feed'), true);
  assert.equal(c.finished('r1', 'sent', T + 500, 'feed'), true, 'two real forwards in a row are two forwards');

  const d = new LiveRoutes();
  assert.equal(d.finished('r1', 'sent', T, 'feed'), true);
  assert.equal(d.finished('r1', 'sent', T + 10_000, 'refresh'), true, 'long after, a refresh is reporting something new');
});

test('it says when something will change by itself, so the page can look again then and not before', () => {
  const live = new LiveRoutes();
  assert.equal(live.nextChange(T), null, 'nothing going on: nothing to wait for');
  live.arrived('r1', T);
  assert.equal(live.nextChange(T), IN_MS, 'the dot reaches the middle');
  live.finished('r1', 'sent', T + 5000);
  assert.equal(live.nextChange(T + 5000), OUT_MS, 'the dot reaches the last chat');
  assert.equal(live.nextChange(T + 5000 + OUT_MS), 2200, 'the light goes out');
  assert.equal(live.nextChange(T + 5000 + OUT_MS + 2200), null);
});
