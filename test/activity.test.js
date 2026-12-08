import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Activity } from '../src/activity.js';

test('the list keeps the newest entries, newest first, up to its size', () => {
  const a = new Activity(3);
  for (const n of [1, 2, 3, 4]) a.push({ n });
  assert.deepEqual(a.list().map((x) => x.n), [4, 3, 2]);
  assert.deepEqual(a.list(1).map((x) => x.n), [4]);
});

test('what is pushed or announced reaches listeners as it happens, and an announcement is not kept in the list', () => {
  const a = new Activity();
  const seen = [];
  const stop = a.subscribe((e) => seen.push(e));
  a.arrived({ ruleId: 'r1', destination: 'Archive' });
  a.push({ ruleId: 'r1', kind: 'sent' });
  assert.deepEqual(seen.map((e) => e.type), ['arrived', 'activity']);
  assert.equal(seen[0].ruleId, 'r1');
  assert.equal(typeof seen[0].ts, 'number');
  assert.equal(seen[1].entry.kind, 'sent');
  assert.deepEqual(a.list().map((x) => x.kind), ['sent'], 'only the outcome is kept');

  stop();
  a.push({ kind: 'sent' });
  assert.equal(seen.length, 2, 'a listener that stopped hears nothing more');
  assert.equal(a.subscribers, 0);
});

test('a listener that throws does not stop the others, or the forwarding', () => {
  const a = new Activity();
  const seen = [];
  a.subscribe(() => {
    throw new Error('closed connection');
  });
  a.subscribe((e) => seen.push(e.type));
  assert.doesNotThrow(() => a.push({ kind: 'sent' }));
  assert.deepEqual(seen, ['activity']);
  assert.equal(a.list().length, 1, 'the entry is kept anyway');
});
