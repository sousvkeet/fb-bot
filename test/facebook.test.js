import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import { composePostText } from '../src/facebook.js';

describe('composePostText', () => {
  test('appends the link when the text doesn\'t already carry it, and never twice', () => {
    assert.equal(composePostText('Deal', 'https://x.test/p'), 'Deal\n\nhttps://x.test/p');
    assert.equal(composePostText('Deal https://x.test/p now', 'https://x.test/p'), 'Deal https://x.test/p now');
    assert.equal(composePostText('', 'https://x.test/p'), 'https://x.test/p');
    assert.equal(composePostText('just text', ''), 'just text');
    assert.equal(composePostText('', ''), '');
  });
});